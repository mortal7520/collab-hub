/**
 * CollabHub v3.2.0 — Cross-connection & cross-process SSE stream isolation, hubBus ordering,
 * DB ownership verification, ACTIVE_RUNS isolation, Token/Cache/TOON/A2A/OTLP extensions,
 * lifecycle hooks, and deliverable quality gates (Rounds 39–45 + v3.2/v4 extensions).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { createApprovalRequest } from '../src/approval-gates.mjs';
import { bootstrapWorkspace } from '../src/bootstrap.mjs';
import { MEMORY_DIR, normalizeRole } from '../src/config.mjs';
import {
  bindDbCanonicalPath, clearMemberCooldown, getBusStreamKey, getCommittedMemorySnapshot,
  getDbInstanceId, isChannelProjectAuthDenied, logEvent, recordChannelProjectAuthDenied,
  upsertMemberStatus,
} from '../src/db.mjs';
import { createHotBackup } from '../src/doctor.mjs';
import { recordEvidenceReceipt, scanProjectAssets, upsertExplorationNode } from '../src/dual-graph.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from '../src/event-bus.mjs';
import { appendTaskLog, cancelTask, dispatchBackgroundTask, getTaskLogs } from '../src/executors.mjs';
import { buildHandoffPack } from '../src/handoff-pack.mjs';
import { buildA2AAgentCard, exportOtlpGenAiTraces } from '../src/interop.mjs';
import { getLiveAgentUsage, recordMcpClientActivity } from '../src/live-usage.mjs';
import { getToolsForProfile, handleToolCall } from '../src/mcp-server.mjs';
import { flushPendingMemoryExports, listMemoryNotes, resolveIsolatedMemoryDir, writeMemoryNote } from '../src/memory.mjs';
import { planDispatch } from '../src/prober.mjs';
import { DESIGN_PRESETS, auditDeliverableQuality, scaffoldDesignSystemMd, scaffoldVibeSpecMd } from '../src/quality-gate.mjs';
import { listRecipes } from '../src/recipes.mjs';
import { registerAgent } from '../src/registry.mjs';
import { planWorkOrder } from '../src/router.mjs';
import { saveIncidentLesson } from '../src/self-improve.mjs';
import { buildSessionBrief, runLifecycleHook } from '../src/session-hooks.mjs';
import { applySetup, planSetup } from '../src/setup.mjs';
import { computeAgentTelemetry } from '../src/telemetry.mjs';
import { encodeToon, estimateToonSavings } from '../src/toon.mjs';
import { saveTrigger, startTriggerScheduler } from '../src/triggers.mjs';
import { saveWebhook, startWebhookDispatcher } from '../src/webhooks.mjs';
import { getRoomStatus } from '../src/workspace-room.mjs';
import { cleanupWorktree, createWorktree, verifyWorktree } from '../src/worktree.mjs';
import {
  DB_MODULE_HREF, NOOP_DISCOVER_DEPS, assertExists, assertIncludesAll, callMcpTool,
  countEvents, countMeta, countRows, createTrackedRoom, delMeta, execRemoteDb, getMeta,
  gitExec, initGitRepo, insertRawTask, latestEventPayload, logRoom, readText, realpath,
  seedFailingPendingExports, setMeta, sleepMs, startDash, withFsErrorOnce, withTempTrigger,
  withTestScope, writeLockedNote, writeText,
} from './v32-helpers.mjs';

function remoteLogEvents(s, dbPath, memSubdir, events, { inTx = false } = {}) {
  const lines = events.map((ev) => `logEvent(cdb, ${JSON.stringify(ev)});`).join('\n');
  execRemoteDb(dbPath, path.join(s.tmp.root, memSubdir), `
    import { openHubDb, logEvent } from ${JSON.stringify(DB_MODULE_HREF)};
    const cdb = openHubDb(${JSON.stringify(dbPath)});
    ${inTx ? "cdb.exec('BEGIN IMMEDIATE;');" : ''}
    ${lines}
    ${inTx ? "cdb.exec('COMMIT;');" : ''}
    cdb.close();
  `);
}

function remoteBulkEvents(s, dbPath, memSubdir, eventType, count) {
  execRemoteDb(dbPath, path.join(s.tmp.root, memSubdir), `
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    const cdb = openHubDb(${JSON.stringify(dbPath)});
    const now = new Date().toISOString();
    cdb.exec('BEGIN IMMEDIATE;');
    const ins = cdb.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)');
    for (let i = 1; i <= ${count}; i++) ins.run(${JSON.stringify(eventType)}, 'dsh', JSON.stringify({ i }), now);
    cdb.exec('COMMIT;');
    cdb.close();
  `);
}

test('v3.2 Codex Round 39/40 Adversarial Remediations (6 P2 + 1 P3 Fixes)', () => withTestScope('collabhub-r40-', async (s) => {
  // 1. R39 P2-1: Writable hot backup DB copy must NEVER overwrite original DB's exported Markdown notes
  const [origDbPath, copyDbPath] = [s.dbPath('r40-orig.db'), s.dbPath('r40-copy.db')];
  const [origMemDir, copyMemDir] = [path.join(s.tmp.root, 'mem-orig'), path.join(s.tmp.root, 'mem-copy')];

  const dbOrig = s.openDb(origDbPath);
  writeLockedNote(s, origDbPath, dbOrig, 'test.lock_alpha', {
    project: 'r40-p21', slug: 'shared', title: 'Alpha Title', author: 'codex',
    content: 'alpha-stale-content', memoryDir: origMemDir,
  });

  const bak = createHotBackup(dbOrig, { backupDir: path.join(s.tmp.root, 'backups') });
  writeMemoryNote(dbOrig, {
    project: 'r40-p21', slug: 'shared', title: 'Beta Title', author: 'claude',
    content: 'beta-authoritative-content', memoryDir: origMemDir,
  });
  const origNotePath = path.join(origMemDir, 'r40-p21', 'shared.md');
  assert.ok(readText(origNotePath).includes('beta-authoritative-content'));
  assert.equal(countMeta(dbOrig, 'memory_note_pending_export:%', { like: true }), 0);

  fs.copyFileSync(bak.backup_path, copyDbPath);
  const dbCopy = s.openDb(copyDbPath);
  listMemoryNotes(dbCopy, { project: 'r40-p21' });
  const afterBackupOpenText = readText(origNotePath);
  assertIncludesAll(afterBackupOpenText, ['beta-authoritative-content', 'Beta Title']);
  assert.equal(afterBackupOpenText.includes('alpha-stale-content'), false);
  writeMemoryNote(dbCopy, {
    project: 'r40-p21-copy', slug: 'own-note', title: 'Copy Own Note', author: 'codex',
    content: 'copy-own-content', memoryDir: copyMemDir,
  });
  assert.ok(readText(path.join(copyMemDir, 'r40-p21-copy', 'own-note.md')).includes('copy-own-content'));

  // 2. R39 P2-2: 100 failing pending exports must NOT starve healthy #101 export on reopen
  const p22DbPath = s.dbPath('r40-p22-page.db');
  const blockerFile = path.join(s.tmp.root, 'r40-not-a-dir');
  writeText(blockerFile, 'regular-file-blocker');
  const dbP22 = s.openDb(p22DbPath);
  const { healthyPath } = seedFailingPendingExports(s, p22DbPath, dbP22, {
    prefix: 'r40-p22-batch', failCount: 100, badMemDir: path.join(blockerFile, 'sub'),
    goodMemDir: path.join(s.tmp.root, 'mem-p22-good'), lockEventType: 'test.lock_101',
    healthyTitle: 'Healthy 101', healthyContent: 'healthy-101-content',
  });
  assert.equal(fs.existsSync(healthyPath), false);
  assert.equal(countMeta(dbP22, 'memory_note_pending_export:%', { like: true }), 101);
  s.closeDb(dbP22);

  const dbP22Reopen = s.openDb(p22DbPath);
  assert.equal(fs.existsSync(healthyPath), true, 'keyset pagination must reach and flush healthy row #101 despite 100 failing earlier rows');
  assert.ok(readText(healthyPath).includes('healthy-101-content'));
  assert.equal(countMeta(dbP22Reopen, 'memory_note_pending_export:%', { like: true }), 100);

  // Main DB for P2-3 .. P3-7
  const db = s.openDb(s.tmp.dbPath);

  // 3. R39 P2-3: Legacy R38 non-empty truncated '# Par' charter must NOT be cleared as complete
  const p23LegDir = s.mkProj('r40-p23-leg');
  await createTrackedRoom(s, db, { name: 'r40-p23-leg', projectDir: p23LegDir, goal: 'Legacy partial charter protection' });
  const legRealDir = realpath(p23LegDir);
  const legCharterPath = path.join(legRealDir, 'COLLAB-ROOM.md');
  writeText(legCharterPath, '# Par');
  const legToken = 'legtoken123456';
  setMeta(db, 'room_create_token:room_r40-p23-leg', legToken);
  setMeta(db, 'room_pending_scaffold:room_r40-p23-leg', {
    room_id: 'room_r40-p23-leg', room_dir: legRealDir, root_abs: realpath(s.tmp.ws),
    create_op_token: legToken, write_agent_pointers: false, create_git_repo: false,
    dir_changed: false, needs_missing_file_reconcile: false, had_claims_before: false,
    had_room_log_before: false, prior_sibling_room_ids: [], created_at: new Date().toISOString(),
  });
  const stLeg = getRoomStatus(db, 'r40-p23-leg');
  assert.equal(readText(legCharterPath), '# Par', 'legacy unknown file must not be overwritten');
  assert.equal(countMeta(db, 'room_pending_scaffold:room_r40-p23-leg'), 1, 'legacy non-empty mismatching COLLAB-ROOM.md must keep room_pending_scaffold=1 instead of silent deletion');
  assert.ok(String(stLeg.scaffold_error || '').includes('ROOM_SCAFFOLD_CONFLICT'));

  // 4. R39 P2-4: linkSync ENOTSUP/EPERM must fail closed and NEVER fall back to overwriting renameSync
  const p24NoLinkDir = s.mkProj('r40-p24-nolink');
  const origLink = fs.linkSync;
  const origRename = fs.renameSync;
  let renameCalledOnTarget = false;
  const rLink = s.patch(fs, 'linkSync', (src, dst) => {
    if (String(dst).startsWith(p24NoLinkDir)) throw Object.assign(new Error('Operation not supported'), { code: 'ENOTSUP' });
    return origLink.call(fs, src, dst);
  });
  const rRen = s.patch(fs, 'renameSync', (src, dst) => {
    if (String(dst).startsWith(p24NoLinkDir) && String(dst).endsWith('COLLAB-ROOM.md')) renameCalledOnTarget = true;
    return origRename.call(fs, src, dst);
  });
  try {
    await assert.rejects(() => createTrackedRoom(s, db, { name: 'r40-p24-nolink', projectDir: p24NoLinkDir }), /EXCLUSIVE_PUBLISH_UNSUPPORTED/);
  } finally { rRen(); rLink(); }
  assert.equal(renameCalledOnTarget, false, 'writeFileExclusiveAtomic must NEVER fall back to overwriting renameSync');
  assert.equal(fs.existsSync(path.join(p24NoLinkDir, 'COLLAB-ROOM.md')), false);
  assert.equal(fs.readdirSync(p24NoLinkDir).some((n) => n.includes('.tmp.')), false);
  assert.equal(countMeta(db, 'room_pending_scaffold:room_r40-p24-nolink'), 1);

  // 5. R39 P2-5: Log line whose message quotes <!-- room_log_archived:... --> retains log_pending until completed
  const [p25PriorDir, p25NewDir] = [s.mkProj('r40-p25-prior'), s.mkProj('r40-p25-new')];
  const r25 = await createTrackedRoom(s, db, { name: 'r40-p25-quote', projectDir: p25PriorDir, goal: 'Quoted archive marker EOF tail check' });
  const myDbId40 = getDbInstanceId(db);
  const quoteRow = logRoom(db, r25.room_id, `Quoting old line <!-- room_log_archived:${myDbId40}:1 -->`);
  const p25PriorLog = path.join(realpath(p25PriorDir), 'ROOM-LOG.md');
  const fullText25 = readText(p25PriorLog);
  const tagSuffix25 = ` <!-- room_log_id:${myDbId40}:${quoteRow.id} -->`;
  const quoteLine25 = fullText25.split(/\r?\n/).find((l) => l.includes(tagSuffix25));
  assert.ok(quoteLine25);
  const prefixLines25 = fullText25.replace(/\r?\n$/, '').split(/\r?\n/).slice(0, -1);
  writeText(p25PriorLog, `${prefixLines25.join('\n')}\n${quoteLine25.slice(0, quoteLine25.indexOf(tagSuffix25))}`);

  await createTrackedRoom(s, db, { name: 'r40-p25-quote', projectDir: p25NewDir, goal: 'Moved while quoted archive line truncated' });
  assert.equal(countMeta(db, 'room_orphan_cleanup:room_r40-p25-quote%', { like: true }), 1, 'unterminated log line quoting room_log_archived: must retain log_pending=1 until own tag completes');
  fs.appendFileSync(p25PriorLog, `${tagSuffix25}\n`, 'utf8');
  getRoomStatus(db, 'r40-p25-quote');
  const archivedLog25 = readText(p25PriorLog);
  assert.ok(archivedLog25.includes(`<!-- room_log_archived:${myDbId40}:${quoteRow.id} -->`), 'completed line must be archived on cleanup retry');
  assert.equal(archivedLog25.includes(tagSuffix25), false);
  assert.equal(countMeta(db, 'room_orphan_cleanup:room_r40-p25-quote%', { like: true }), 0);

  // 6. R39 P2-6: Earlier memory.write listener calling getRoomStatus never drops room.created on hubBus
  const p26BusDir = s.mkProj('r40-p26-bus');
  let createdEvCount = 0;
  let scaffoldedEvPayload = null;
  const offBus26 = s.onBus((ev) => {
    if (ev?.type === 'memory.write' && ev?.payload?.project === 'r40-p26-bus') getRoomStatus(db, 'room_r40-p26-bus');
    else if (ev?.type === 'room.created' && ev?.payload?.room_name === 'r40-p26-bus') createdEvCount += 1;
    else if (ev?.type === 'room.scaffolded' && ev?.payload?.room_name === 'r40-p26-bus') scaffoldedEvPayload = ev.payload;
  });
  const res26 = await createTrackedRoom(s, db, {
    name: 'r40-p26-bus', projectDir: p26BusDir, goal: 'Earlier listener commit batch event delivery',
    createGitRepo: true, writeAgentPointers: true,
  });
  offBus26();
  assert.equal(createdEvCount, 1, 'hubBus subscribers MUST receive room.created even when earlier memory.write listener flushed scaffold');
  assert.ok(scaffoldedEvPayload, 'hubBus subscribers MUST also receive room.scaffolded with final git & files summary');
  assert.equal(scaffoldedEvPayload.git_initialized, true);
  assert.equal(res26.git_initialized, true);
  for (const f of ['COLLAB-ROOM.md', 'CLAIMS.md', 'ROOM-LOG.md']) assert.ok(res26.files_written.includes(f));

  // 7. R39 P3-7: Phase 1 rollback after .git + COLLAB-ROOM.md preserves git_initialized=true & files_written on retry
  const p37Dir = s.mkProj('r40-p37');
  await withTempTrigger(db, 'tmp_fail_p37_result', "BEFORE INSERT ON hub_meta WHEN NEW.key = 'room_create_result:room_r40-p37' BEGIN SELECT RAISE(ABORT, 'inject phase1 room_create_result fail'); END;", async () => {
    await assert.rejects(
      () => createTrackedRoom(s, db, {
        name: 'r40-p37', projectDir: p37Dir, goal: 'Phase 1 rollback git/files tracking recovery',
        createGitRepo: true, writeAgentPointers: true,
      }),
      /inject phase1 room_create_result fail/,
    );
  });
  assertExists(p37Dir, ['.git', 'COLLAB-ROOM.md']);
  assert.equal(countMeta(db, 'room_pending_scaffold:room_r40-p37'), 1);
  s.closeDb(db);

  const dbReopen37 = s.openDb(s.tmp.dbPath);
  getRoomStatus(dbReopen37, 'r40-p37');
  assert.equal(countMeta(dbReopen37, 'room_pending_scaffold:room_r40-p37'), 0);
  const savedRes37 = JSON.parse(getMeta(dbReopen37, 'room_create_result:room_r40-p37'));
  assert.equal(savedRes37.git_initialized, true, 'retry after Phase 1 rollback must preserve git_initialized=true from had_git_before=false');
  for (const f of ['COLLAB-ROOM.md', 'AGENTS.md', 'CLAUDE.md', 'CLAIMS.md', 'ROOM-LOG.md']) assert.ok(savedRes37.files_written.includes(f));
  const parsedEv37 = latestEventPayload(dbReopen37, 'room.scaffolded', 'room_r40-p37');
  assert.equal(parsedEv37.git_initialized, true);
  assert.ok(parsedEv37.files_written.includes('COLLAB-ROOM.md'));
}));

test('v3.2 Codex Round 40/41 Adversarial Remediations (7 P2 + 2 P3 Fixes)', () => withTestScope('collabhub-r41-', async (s) => {
  // 1. R40 P2-1 + P3-1: Legacy R39 backup lacking owner_db_path/db_canonical_path & cloned copy isolation + strict throw
  const p21OrigDbPath = s.dbPath('r41-p21-orig.db');
  const p21R39CopyPath = s.dbPath('r41-p21-r39copy.db');
  const p21R40CopyPath = s.dbPath('r41-p21-r40copy.db');
  const p21MemDir = path.join(s.tmp.root, 'p21-mem-orig');
  s.trackMem('r41-p21-def');

  const dbOrig = s.openDb(p21OrigDbPath);
  writeLockedNote(s, p21OrigDbPath, dbOrig, 'test.r41_alpha_lock', {
    project: 'r41-p21-explicit', slug: 'note1', title: 'Alpha Title', content: 'alpha-old-content', memoryDir: p21MemDir,
  });

  const r40Bak = createHotBackup(dbOrig, { backupDir: path.join(s.tmp.root, 'p21-backups') });
  writeMemoryNote(dbOrig, { project: 'r41-p21-explicit', slug: 'note1', title: 'Beta Title', content: 'beta-live-content', memoryDir: p21MemDir });
  const origExplicitPath = path.join(p21MemDir, 'r41-p21-explicit', 'note1.md');
  assert.ok(readText(origExplicitPath).includes('beta-live-content'));

  writeMemoryNote(dbOrig, { project: 'r41-p21-def', slug: 'inherited', title: 'Source Inherited', content: 'source-default-dir-beta' });
  const defaultNotePath = path.join(MEMORY_DIR, 'r41-p21-def', 'inherited.md');
  assert.ok(readText(defaultNotePath).includes('source-default-dir-beta'));
  s.closeDb(dbOrig);

  fs.copyFileSync(r40Bak.backup_path, p21R39CopyPath);
  const rawR39 = s.openRawDb(p21R39CopyPath);
  delMeta(rawR39, 'db_canonical_path');
  const legPending = rawR39.prepare("SELECT key, value FROM hub_meta WHERE key >= 'memory_note_pending_export:' AND key < 'memory_note_pending_export;'").all();
  assert.equal(legPending.length, 1);
  for (const r of legPending) {
    const parsed = JSON.parse(r.value);
    delete parsed.owner_db_path;
    rawR39.prepare('UPDATE hub_meta SET value = ? WHERE key = ?').run(JSON.stringify(parsed), r.key);
  }
  s.closeRawDb(rawR39);

  const dbR39Copy = s.openDb(p21R39CopyPath);
  listMemoryNotes(dbR39Copy);
  assert.ok(readText(origExplicitPath).includes('beta-live-content'), 'legacy R39 backup without owner_db_path must NOT overwrite source beta');
  assert.equal(readText(origExplicitPath).includes('alpha-old-content'), false);
  assert.equal(countMeta(dbR39Copy, 'memory_note_pending_export:%', { like: true }), 1);
  assert.throws(() => flushPendingMemoryExports(dbR39Copy, { bestEffort: false }), /LEGACY_EXPORT_OWNERSHIP_UNVERIFIED/);

  fs.copyFileSync(r40Bak.backup_path, p21R40CopyPath);
  const dbR40Copy = s.openDb(p21R40CopyPath);
  assert.equal(readText(origExplicitPath).includes('alpha-old-content'), false);
  assert.throws(() => flushPendingMemoryExports(dbR40Copy, { bestEffort: false }), /CROSS_DB_EXPORT_BLOCKED/);

  writeMemoryNote(dbR40Copy, { project: 'r41-p21-def', slug: 'inherited', title: 'Copy Edited Title', content: 'copy-edited-body' });
  assert.ok(readText(defaultNotePath).includes('source-default-dir-beta'), 'cloned copy using default memoryDir must not clobber live MEMORY_DIR');
  assert.equal(readText(defaultNotePath).includes('copy-edited-body'), false);
  const copyIsolatedPath = path.join(resolveIsolatedMemoryDir(dbR40Copy), 'r41-p21-def', 'inherited.md');
  assert.ok(copyIsolatedPath.includes('r41-p21-r40copy.db.'));
  assert.ok(readText(copyIsolatedPath).includes('copy-edited-body'));

  assert.equal(fs.existsSync(path.join(p21MemDir, 'r41-p21-explicit', '.collab-hub-db-owner.json')), true);
  writeMemoryNote(dbR40Copy, { project: 'r41-p21-explicit', slug: 'note1', title: 'Copy Explicit Attempt', content: 'copy-clobber-attempt', memoryDir: p21MemDir });
  assert.ok(readText(origExplicitPath).includes('beta-live-content'), 'dir ownership marker must block explicit cross-DB overwrite');
  assert.equal(readText(origExplicitPath).includes('copy-clobber-attempt'), false);

  // 2. R40 P2-2: Persisted resume cursor prevents starvation past maxScan (120 failing + #121 healthy)
  const p22DbPath = s.dbPath('r41-p22-cursor.db');
  const p22Blocker = path.join(s.tmp.root, 'r41-p22-fileblocker');
  writeText(p22Blocker, 'blocker');
  const dbCursor = s.openDb(p22DbPath);
  const { healthyPath: tailHealthyPath } = seedFailingPendingExports(s, p22DbPath, dbCursor, {
    prefix: 'r41-p22-c', slugPrefix: 's', failCount: 120,
    badMemDir: path.join(p22Blocker, 'bad'), goodMemDir: path.join(s.tmp.root, 'r41-p22-good'),
    lockEventType: 'test.r41_cursor_lock', healthyTitle: 'Healthy 121', healthyContent: 'healthy-121-exported',
  });
  assert.equal(fs.existsSync(tailHealthyPath), false);
  assert.equal(countMeta(dbCursor, 'memory_note_pending_export:%', { like: true }), 121);

  assert.equal(flushPendingMemoryExports(dbCursor, { bestEffort: true, maxScan: 100 }).flushed, 0);
  assert.ok(getMeta(dbCursor, 'memory_note_pending_export_cursor'));
  assert.equal(flushPendingMemoryExports(dbCursor, { bestEffort: true, maxScan: 100 }).flushed, 1, 'persisted resume cursor must prevent starvation past maxScan');
  assert.equal(fs.existsSync(tailHealthyPath), true);
  assert.ok(readText(tailHealthyPath).includes('healthy-121-exported'));
  assert.equal(countMeta(dbCursor, 'memory_note_pending_export:%', { like: true }), 120);

  // 3. R40 P2-3: Path containing 'readonly-archive' is NOT misclassified as SQLITE_READONLY
  const p23DbPath = s.dbPath('r41-p23-readonly-str.db');
  const p23Blocker = path.join(s.tmp.root, 'r41-p23-blocker');
  writeText(p23Blocker, 'blocker');
  const p23ReadonlyNamedBadDir = path.join(p23Blocker, 'readonly-archive', 'sub');
  const p23GoodDir = path.join(s.tmp.root, 'r41-p23-good');
  const roPairs = ['aaa', 'bbb'].map((suffix, idx) => {
    const proj = `r41-p23-${suffix}-${idx}`;
    const slug = `n-${suffix}`;
    return { proj, slug, h: createHash('sha256').update(`${proj}\0${slug}`).digest('hex').slice(0, 24) };
  }).sort((a, b) => a.h.localeCompare(b.h));

  const dbP23 = s.openDb(p23DbPath);
  dbP23.exec('BEGIN IMMEDIATE;');
  writeMemoryNote(dbP23, { project: roPairs[0].proj, slug: roPairs[0].slug, title: 'Fail readonly path', content: 'blocked enotdir readonly-archive', memoryDir: p23ReadonlyNamedBadDir });
  dbP23.exec('COMMIT;');

  writeLockedNote(s, p23DbPath, dbP23, 'test.r41_ro_lock', {
    project: roPairs[1].proj, slug: roPairs[1].slug, title: 'Healthy After Readonly Path', content: 'healthy-after-readonly-name', memoryDir: p23GoodDir,
  });

  const roRes = flushPendingMemoryExports(dbP23, { bestEffort: true });
  assert.equal(roRes.flushed, 1, 'ENOTDIR on readonly-archive path must not abort sweep as SQLITE_READONLY');
  assert.equal(roRes.errors.length, 1);
  assert.ok(readText(path.join(p23GoodDir, roPairs[1].proj, `${roPairs[1].slug}.md`)).includes('healthy-after-readonly-name'));

  // Main DB for P2-4 .. P3-2
  const db = s.openDb(s.tmp.dbPath);

  // 4. R40 P2-4: Retrying createCollabRoom over unresolved ROOM_SCAFFOLD_CONFLICT preserves conflict & pending
  const p24RetryDir = s.mkProj('r41-p24-retry');
  await createTrackedRoom(s, db, { name: 'r41-p24-retry', projectDir: p24RetryDir, goal: 'Conflict retry persistence' });
  const p24Real = realpath(p24RetryDir);
  const p24Charter = path.join(p24Real, 'COLLAB-ROOM.md');
  writeText(p24Charter, '# Par');
  const p24LegacyToken = 'legretry000111';
  const nowP24 = new Date().toISOString();
  setMeta(db, 'room_create_token:room_r41-p24-retry', p24LegacyToken, nowP24);
  setMeta(db, 'room_pending_scaffold:room_r41-p24-retry', {
    room_id: 'room_r41-p24-retry', room_dir: p24Real, root_abs: realpath(s.tmp.ws),
    create_op_token: p24LegacyToken, write_agent_pointers: false, create_git_repo: false,
    dir_changed: false, needs_missing_file_reconcile: false, had_claims_before: false,
    had_room_log_before: false, prior_sibling_room_ids: [], created_at: nowP24,
  }, nowP24);
  await assert.rejects(() => createTrackedRoom(s, db, { name: 'r41-p24-retry', projectDir: p24RetryDir, goal: 'Conflict retry persistence' }), /ROOM_SCAFFOLD_CONFLICT/);
  assert.equal(readText(p24Charter), '# Par');
  assert.equal(countMeta(db, 'room_pending_scaffold:room_r41-p24-retry'), 1);

  // 5. R40 P2-5: Two rooms created in same empty dir inside one TX both complete cleanly
  const p25SharedEmptyDir = s.mkProj('r41-p25-shared');
  db.exec('BEGIN IMMEDIATE;');
  await createTrackedRoom(s, db, { name: 'r41-p25-a', projectDir: p25SharedEmptyDir, goal: 'Shared dir room A', createGitRepo: true, writeAgentPointers: true });
  await createTrackedRoom(s, db, { name: 'r41-p25-b', projectDir: p25SharedEmptyDir, goal: 'Shared dir room B', createGitRepo: true, writeAgentPointers: true });
  db.exec('COMMIT;');
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM collab_rooms WHERE room_id IN ('room_r41-p25-a', 'room_r41-p25-b')"), 2);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM events WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') IN ('room_r41-p25-a', 'room_r41-p25-b')"), 2);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM hub_meta WHERE key IN ('room_pending_scaffold:room_r41-p25-a', 'room_pending_scaffold:room_r41-p25-b')"), 0);
  assertExists(p25SharedEmptyDir, ['COLLAB-ROOM.md', 'CLAIMS.md', 'ROOM-LOG.md']);

  // 6. R40 P2-6: Atomic Phase 3 room.scaffolded insert rolls back room_pending_scaffold deletion on error
  const p26Dir = s.mkProj('r41-p26-fail');
  await withTempTrigger(
    db, 'tmp_fail_r41_scaffold_ev',
    "BEFORE INSERT ON events WHEN NEW.event_type = 'room.scaffolded' AND json_extract(NEW.payload_json, '$.room_id') = 'room_r41-p26-fail' BEGIN SELECT RAISE(ABORT, 'inject room.scaffolded event insert failure'); END;",
    () => assert.rejects(
      () => createTrackedRoom(s, db, { name: 'r41-p26-fail', projectDir: p26Dir, goal: 'Atomic scaffolded event gate', createGitRepo: true }),
      /inject room\.scaffolded event insert failure/,
    ),
  );
  assert.equal(countEvents(db, 'room.scaffolded', { roomId: 'room_r41-p26-fail' }), 0);
  assert.equal(countMeta(db, 'room_pending_scaffold:room_r41-p26-fail'), 1);

  getRoomStatus(db, 'r41-p26-fail');
  assert.equal(countEvents(db, 'room.scaffolded', { roomId: 'room_r41-p26-fail' }), 1);
  assert.equal(countMeta(db, 'room_pending_scaffold:room_r41-p26-fail'), 0);

  // 7. R40 P2-7: Re-entrant memory.write listener calling getRoomStatus preserves strict SSE & hubBus ordering + Last-Event-ID resume
  const p27Dir = s.mkProj('r41-p27-sse');
  const sseSrv = await startDash(s, db);
  const busObserved = [];
  const offBus27 = s.onBus((ev) => {
    if ((ev?.type === 'memory.write' && ev?.payload?.project === 'r41-p27-sse')
      || ((ev?.type === 'room.created' || ev?.type === 'room.scaffolded') && ev?.payload?.room_name === 'r41-p27-sse')) {
      busObserved.push({ id: ev.id, type: ev.type });
    }
    if (ev?.type === 'memory.write' && ev?.payload?.project === 'r41-p27-sse') getRoomStatus(db, 'room_r41-p27-sse');
  });

  const liveSse = sseSrv.sse();
  await liveSse.waitConnected();
  await createTrackedRoom(s, db, { name: 'r41-p27-sse', projectDir: p27Dir, goal: 'SSE monotonic Last-Event-ID resume ordering', createGitRepo: true });
  await liveSse.waitFor((b) => b.includes('room.scaffolded') && b.includes('r41-p27-sse'));
  await sleepMs(30);
  const ssePairs = liveSse.frames().filter((x) => (x.data.type === 'memory.write' && x.data.payload?.project === 'r41-p27-sse')
    || ((x.data.type === 'room.created' || x.data.type === 'room.scaffolded') && x.data.payload?.room_name === 'r41-p27-sse'));
  liveSse.close();
  offBus27();

  assert.deepEqual(busObserved.map((e) => e.type), ['memory.write', 'room.created', 'room.scaffolded'], 'hubBus MUST deliver memory.write -> room.created -> room.scaffolded in strict ascending ID order');
  assert.ok(busObserved[0].id < busObserved[1].id && busObserved[1].id < busObserved[2].id);
  assert.deepEqual(ssePairs.map((x) => x.data.type), ['memory.write', 'room.created', 'room.scaffolded']);

  const resumed = await sseSrv.collectSse((b) => b.includes('room.scaffolded') && b.includes('r41-p27-sse'), { lastEventId: ssePairs[0].sseId });
  assert.ok(resumed.raw.includes('room.created'), 'SSE Last-Event-ID resume must never skip room.created');
  assert.ok(resumed.raw.includes('room.scaffolded'));
  await sseSrv.close();

  // 8. R40 P3-2: Empty pre-existing/concurrent .git directory must NOT report git_initialized=true
  const p32Dir = s.mkProj('r41-p32-git');
  await withFsErrorOnce(
    s, 'mkdirSync', (p) => path.resolve(String(p)) === path.resolve(path.join(p32Dir, 'inbox')),
    Object.assign(new Error('EBUSY pause before git'), { code: 'EBUSY' }),
    () => assert.rejects(
      () => createTrackedRoom(s, db, { name: 'r41-p32-git', projectDir: p32Dir, goal: 'Empty .git directory rejection', createGitRepo: true }),
      /EBUSY pause before git/,
    ),
  );
  fs.mkdirSync(path.join(p32Dir, '.git'), { recursive: true });
  getRoomStatus(db, 'r41-p32-git');
  assert.equal(countMeta(db, 'room_pending_scaffold:room_r41-p32-git'), 0);
  assert.equal(JSON.parse(getMeta(db, 'room_create_result:room_r41-p32-git')).git_initialized, false, 'empty .git directory must NOT report git_initialized=true');
  assert.equal(latestEventPayload(db, 'room.scaffolded', 'room_r41-p32-git').git_initialized, false);
}));

test('v3.2 Codex Round 41/42 Adversarial Remediations (1 P1 + 5 P2 + 2 P3 Fixes)', () => withTestScope('collabhub-r42-', async (s) => {
  const origRead = fs.readFileSync;
  const origMkdir = fs.mkdirSync;
  const origRename = fs.renameSync;
  const origLink = fs.linkSync;

  // 1. R41 P1: Listener opening a new TX must NEVER deliver uncommitted/rolled-back events
  const dbP1 = s.openDb(s.dbPath('r42-p1-txbus.db'));
  const p1Observed = [];
  let p1OpenedDraftTx = false;
  const offP1 = s.onBus((ev) => {
    if (String(ev?.type || '').startsWith('review.')) p1Observed.push({ type: ev.type, id: ev.id, inTxAtDelivery: dbP1.isTransaction });
    if (ev?.type === 'review.committed' && !p1OpenedDraftTx) {
      p1OpenedDraftTx = true;
      dbP1.exec('BEGIN IMMEDIATE;');
      logEvent(dbP1, { eventType: 'review.draft', actor: 'codex', payload: { rolled_back: true } });
    }
  });
  dbP1.exec('BEGIN IMMEDIATE;');
  logEvent(dbP1, { eventType: 'review.committed', actor: 'codex', payload: { ok: true } });
  dbP1.exec('COMMIT;');
  assert.equal(dbP1.isTransaction, true);
  assert.deepEqual(p1Observed.map((x) => x.type), ['review.committed'], 'subscriber must NEVER receive uncommitted review.draft');
  assert.equal(p1Observed[0].inTxAtDelivery, false);

  dbP1.exec('ROLLBACK;');
  assert.equal(dbP1.isTransaction, false);
  assert.deepEqual(p1Observed.map((x) => x.type), ['review.committed'], 'rolled-back review.draft must NEVER deliver after ROLLBACK');
  assert.equal(countEvents(dbP1, 'review.committed'), 1);
  assert.equal(countEvents(dbP1, 'review.draft'), 0);
  offP1();

  const p1PosObserved = [];
  let p1DidCommitFollowup = false;
  const offP1Pos = s.onBus((ev) => {
    if (String(ev?.type || '').startsWith('review.')) p1PosObserved.push({ type: ev.type, id: ev.id, inTx: dbP1.isTransaction });
    if (ev?.type === 'review.committed2' && !p1DidCommitFollowup) {
      p1DidCommitFollowup = true;
      dbP1.exec('BEGIN IMMEDIATE;');
      logEvent(dbP1, { eventType: 'review.followup', actor: 'claude', payload: { committed: true } });
      dbP1.exec('COMMIT;');
    }
  });
  dbP1.exec('BEGIN IMMEDIATE;');
  logEvent(dbP1, { eventType: 'review.committed2', actor: 'codex', payload: { seq: 1 } });
  logEvent(dbP1, { eventType: 'review.committed3', actor: 'codex', payload: { seq: 2 } });
  dbP1.exec('COMMIT;');
  assert.deepEqual(p1PosObserved.map((x) => x.type), ['review.committed2', 'review.committed3', 'review.followup']);
  assert.ok(p1PosObserved[0].id < p1PosObserved[1].id && p1PosObserved[1].id < p1PosObserved[2].id);
  assert.ok(p1PosObserved.every((x) => x.inTx === false));
  offP1Pos();

  // 2. R41 P2: Two DB connections on same SQLite file serialize committed hubBus + SSE + Last-Event-ID resume
  const crossDbPath = s.dbPath('r42-cross-conn.db');
  const crossDir = s.mkProj('r42-cross-sse');
  const dbConnA = s.openDb(crossDbPath);
  const dbConnB = s.openDb(crossDbPath);
  const sseSrv2 = await startDash(s, dbConnA);

  const crossBusObs = [];
  let crossTriggered = false;
  const offCross = s.onBus((ev) => {
    const relevant = (ev?.type === 'memory.write' && ev?.payload?.project === 'r42-cross-sse')
      || ((ev?.type === 'room.created' || ev?.type === 'room.scaffolded') && ev?.payload?.room_name === 'r42-cross-sse')
      || ev?.type === 'r42.after_scaffold';
    if (relevant) crossBusObs.push({ id: ev.id, type: ev.type });
    if (ev?.type === 'memory.write' && ev?.payload?.project === 'r42-cross-sse' && !crossTriggered) {
      crossTriggered = true;
      getRoomStatus(dbConnB, 'room_r42-cross-sse');
    }
  });
  const sse2 = sseSrv2.sse();
  await sse2.waitConnected();
  await createTrackedRoom(s, dbConnA, { name: 'r42-cross-sse', projectDir: crossDir, goal: 'Cross-connection SSE ordering gate' });
  logEvent(dbConnB, { eventType: 'r42.after_scaffold', actor: 'codex', payload: { seq: 4 } });
  await sse2.waitFor('r42.after_scaffold');
  const sseFrames = sse2.frames().filter((x) => (x.data.type === 'memory.write' && x.data.payload?.project === 'r42-cross-sse')
    || ((x.data.type === 'room.created' || x.data.type === 'room.scaffolded') && x.data.payload?.room_name === 'r42-cross-sse')
    || x.data.type === 'r42.after_scaffold');
  sse2.close();
  offCross();

  assert.deepEqual(crossBusObs.map((x) => x.type), ['memory.write', 'room.created', 'room.scaffolded', 'r42.after_scaffold'], 'cross-connection hubBus must serialize events in strict ascending ID order');
  assert.ok(crossBusObs[0].id < crossBusObs[1].id && crossBusObs[1].id < crossBusObs[2].id && crossBusObs[2].id < crossBusObs[3].id);
  assert.deepEqual(sseFrames.map((x) => x.data.type), ['memory.write', 'room.created', 'room.scaffolded', 'r42.after_scaffold'], 'live SSE stream must deliver room.created before room.scaffolded across connections');

  const replayedAfterMem = (await sseSrv2.collectSse('r42.after_scaffold', { lastEventId: sseFrames[0].sseId })).raw;
  const idxRC = replayedAfterMem.indexOf('room.created');
  const idxRS = replayedAfterMem.indexOf('room.scaffolded');
  const idxAft = replayedAfterMem.indexOf('r42.after_scaffold');
  assert.ok(idxRC !== -1 && idxRS !== -1 && idxAft !== -1);
  assert.ok(idxRC < idxRS && idxRS < idxAft);
  assert.ok((await sseSrv2.collectSse('r42.after_scaffold', { lastEventId: sseFrames[2].sseId })).raw.includes('r42.after_scaffold'));
  await sseSrv2.close();

  // 3. R41 P2: Legacy unverified backup lacking db_canonical_path & dir marker isolates first edit
  const legSrcDbPath = s.dbPath('r42-leg-src.db');
  const legCopyDbPath = s.dbPath('r42-leg-copy.db');
  const legExpDir = path.join(s.tmp.root, 'r42-leg-exp-mem');
  s.trackMem('r42-leg-def');

  const dbLegSrc = s.openDb(legSrcDbPath);
  writeMemoryNote(dbLegSrc, { project: 'r42-leg-def', slug: 'legacy-note', title: 'Source Def Title', content: 'source current default' });
  writeMemoryNote(dbLegSrc, { project: 'r42-leg-exp', slug: 'legacy-note', title: 'Source Exp Title', content: 'source current explicit', memoryDir: legExpDir });
  s.closeDb(dbLegSrc);

  const legDefFile = path.join(MEMORY_DIR, 'r42-leg-def', 'legacy-note.md');
  const legExpFile = path.join(legExpDir, 'r42-leg-exp', 'legacy-note.md');
  assert.ok(origRead(legDefFile, 'utf8').includes('source current default'));
  assert.ok(origRead(legExpFile, 'utf8').includes('source current explicit'));

  const rawLeg = s.openRawDb(legSrcDbPath);
  delMeta(rawLeg, 'db_canonical_path');
  s.closeRawDb(rawLeg);
  try { fs.unlinkSync(path.join(MEMORY_DIR, 'r42-leg-def', '.collab-hub-db-owner.json')); } catch {}
  try { fs.unlinkSync(path.join(legExpDir, 'r42-leg-exp', '.collab-hub-db-owner.json')); } catch {}
  fs.copyFileSync(legSrcDbPath, legCopyDbPath);

  const dbLegCopy = s.openDb(legCopyDbPath);
  assert.equal(dbLegCopy.__collabHubOwnershipUnverified, true);
  writeMemoryNote(dbLegCopy, { project: 'r42-leg-def', slug: 'legacy-note', title: 'Copy Edited Def', content: 'edited in copy default' });
  assert.ok(origRead(legDefFile, 'utf8').includes('source current default'), 'legacy copy first edit without memoryDir must NOT overwrite source MEMORY_DIR');
  assert.equal(origRead(legDefFile, 'utf8').includes('edited in copy default'), false);
  assert.ok(origRead(path.join(resolveIsolatedMemoryDir(dbLegCopy), 'r42-leg-def', 'legacy-note.md'), 'utf8').includes('edited in copy default'));

  writeMemoryNote(dbLegCopy, { project: 'r42-leg-exp', slug: 'legacy-note', title: 'Copy Edited Exp', content: 'edited in copy explicit', memoryDir: legExpDir });
  assert.ok(origRead(legExpFile, 'utf8').includes('source current explicit'), 'unverified legacy copy must NOT claim populated directory lacking owner marker');
  assert.equal(fs.existsSync(path.join(legExpDir, 'r42-leg-exp', '.collab-hub-db-owner.json')), false);
  assert.throws(() => flushPendingMemoryExports(dbLegCopy, { project: 'r42-leg-exp', slug: 'legacy-note', bestEffort: false }), /MEMORY_DIR_OWNER_UNVERIFIED/);

  const dbLegBound = s.openDb(legSrcDbPath);
  assert.equal(dbLegBound.__collabHubOwnershipUnverified, true);
  bindDbCanonicalPath(dbLegBound);
  assert.equal(dbLegBound.__collabHubOwnershipUnverified, false);
  writeMemoryNote(dbLegBound, { project: 'r42-leg-exp', slug: 'legacy-note', title: 'Source Updated Exp', content: 'source authorized update', memoryDir: legExpDir });
  assert.ok(origRead(legExpFile, 'utf8').includes('source authorized update'));

  // 4. R41 P2: EBUSY & corrupt .collab-hub-db-owner.json must fail closed without rewriting marker
  const ebusyMemDir = path.join(s.tmp.root, 'r42-ebusy-mem');
  const ebusyProjDir = path.join(ebusyMemDir, 'r42-ebusy');
  const ebusyOwnerPath = path.join(ebusyProjDir, '.collab-hub-db-owner.json');
  const ebusyNotePath = path.join(ebusyProjDir, 'n1.md');
  const dbEbusy = s.openDb(s.dbPath('r42-ebusy-owner.db'));
  writeMemoryNote(dbEbusy, { project: 'r42-ebusy', slug: 'n1', title: 'Ebusy V1', content: 'ebusy-v1-content', memoryDir: ebusyMemDir });
  const origOwnerMarkerRaw = origRead(ebusyOwnerPath, 'utf8');

  let ebusyReadInterceptCount = 0;
  let ownerWriteAttemptedDuringEbusy = false;
  const rRd = s.patch(fs, 'readFileSync', (p, opt) => {
    if (path.resolve(String(p)) === path.resolve(ebusyOwnerPath) && ebusyReadInterceptCount > 0) {
      ebusyReadInterceptCount -= 1;
      throw Object.assign(new Error('EBUSY: owner marker locked'), { code: 'EBUSY' });
    }
    return origRead.call(fs, p, opt);
  });
  const rRn = s.patch(fs, 'renameSync', (src, dst) => {
    if (ebusyReadInterceptCount >= 0 && path.resolve(String(dst)) === path.resolve(ebusyOwnerPath)) ownerWriteAttemptedDuringEbusy = true;
    return origRename.call(fs, src, dst);
  });
  const rLk = s.patch(fs, 'linkSync', (src, dst) => {
    if (ebusyReadInterceptCount >= 0 && path.resolve(String(dst)) === path.resolve(ebusyOwnerPath)) ownerWriteAttemptedDuringEbusy = true;
    return origLink.call(fs, src, dst);
  });
  try {
    ebusyReadInterceptCount = 1;
    writeMemoryNote(dbEbusy, { project: 'r42-ebusy', slug: 'n1', title: 'Ebusy V2', content: 'ebusy-v2-content', memoryDir: ebusyMemDir });
    assert.equal(ownerWriteAttemptedDuringEbusy, false, 'EBUSY on owner marker read must NOT rewrite marker');
    assert.equal(origRead(ebusyOwnerPath, 'utf8'), origOwnerMarkerRaw);
    assert.ok(origRead(ebusyNotePath, 'utf8').includes('ebusy-v1-content'));
    assert.equal(countMeta(dbEbusy, 'memory_note_pending_export:%', { like: true }), 1);

    ebusyReadInterceptCount = 1;
    assert.throws(() => flushPendingMemoryExports(dbEbusy, { project: 'r42-ebusy', slug: 'n1', bestEffort: false }), (err) => err?.code === 'EBUSY');
    assert.equal(ownerWriteAttemptedDuringEbusy, false);
  } finally { rLk(); rRn(); rRd(); }

  flushPendingMemoryExports(dbEbusy, { project: 'r42-ebusy', slug: 'n1', bestEffort: false });
  assert.ok(origRead(ebusyNotePath, 'utf8').includes('ebusy-v2-content'));
  assert.equal(countMeta(dbEbusy, 'memory_note_pending_export:%', { like: true }), 0);

  writeText(ebusyOwnerPath, '{"broken":');
  writeMemoryNote(dbEbusy, { project: 'r42-ebusy', slug: 'n1', title: 'Ebusy V3', content: 'ebusy-v3-content', memoryDir: ebusyMemDir });
  assert.equal(origRead(ebusyOwnerPath, 'utf8'), '{"broken":', 'corrupt owner marker must NOT be silently overwritten');
  assert.ok(origRead(ebusyNotePath, 'utf8').includes('ebusy-v2-content'));
  assert.throws(
    () => flushPendingMemoryExports(dbEbusy, { project: 'r42-ebusy', slug: 'n1', bestEffort: false }),
    (err) => err?.code === 'MEMORY_DIR_OWNER_UNREADABLE' && err?.cause instanceof SyntaxError,
  );

  // 5. R41 P2: Pending sibling room B recovers cleanly after sibling A moves out of shared dir
  const sibDbPath = s.dbPath('r42-sib-moveout.db');
  const sibSharedDir = s.mkProj('r42-sib-shared');
  const sibMovedDir = s.mkProj('r42-sib-moved');
  const dbSib = s.openDb(sibDbPath);
  await withTempTrigger(
    dbSib, 'tmp_fail_r42_sib_b',
    "BEFORE INSERT ON events WHEN NEW.event_type = 'room.scaffolded' AND json_extract(NEW.payload_json, '$.room_id') = 'room_r42-sib-b' BEGIN SELECT RAISE(ABORT, 'inject sib b phase3 fail'); END;",
    async () => {
      dbSib.exec('BEGIN IMMEDIATE;');
      await createTrackedRoom(s, dbSib, { name: 'r42-sib-a', projectDir: sibSharedDir, goal: 'Sibling A primary', writeAgentPointers: true });
      await createTrackedRoom(s, dbSib, { name: 'r42-sib-b', projectDir: sibSharedDir, goal: 'Sibling B delayed recovery', writeAgentPointers: true });
      dbSib.exec('COMMIT;');
      getRoomStatus(dbSib, 'room_r42-sib-a');
      assert.equal(countMeta(dbSib, 'room_pending_scaffold:room_r42-sib-a'), 0);
      assert.equal(countMeta(dbSib, 'room_pending_scaffold:room_r42-sib-b'), 1);
    },
  );
  await createTrackedRoom(s, dbSib, { name: 'r42-sib-a', projectDir: sibMovedDir, goal: 'Sibling A relocated', writeAgentPointers: true });
  s.closeDb(dbSib);

  const dbSibReopen = s.openDb(sibDbPath);
  const sibBStatus = getRoomStatus(dbSibReopen, 'room_r42-sib-b');
  assert.equal(sibBStatus.scaffold_error, undefined);
  assert.equal(sibBStatus.room_dir, realpath(sibSharedDir));
  assert.equal(countMeta(dbSibReopen, 'room_pending_scaffold:room_r42-sib-b'), 0);
  assert.equal(countEvents(dbSibReopen, 'room.scaffolded', { roomId: 'room_r42-sib-b' }), 1);
  assert.equal(countMeta(dbSibReopen, 'room_accepted_scaffold:%', { like: true }), 0);

  // 6. R41 P2: RAISE(IGNORE) on room.scaffolded INSERT must fail closed (keep pending + no phantom bus event)
  const ignoreDbPath = s.dbPath('r42-ignore-ev.db');
  const ignoreDir = s.mkProj('r42-ignore-dir');
  const dbIgnore = s.openDb(ignoreDbPath);
  const ignoreBusSeen = [];
  const offIgn = s.onBus((ev) => {
    if ((ev?.type === 'room.scaffolded' && ev?.payload?.room_id === 'room_r42-ignore') || ev?.type === 'r42.ignored_ev') ignoreBusSeen.push(ev);
  });
  dbIgnore.exec(`
    CREATE TRIGGER tmp_r42_ignore_scaffold BEFORE INSERT ON events
    WHEN NEW.event_type = 'room.scaffolded' AND json_extract(NEW.payload_json, '$.room_id') = 'room_r42-ignore'
    BEGIN SELECT RAISE(IGNORE); END;
    CREATE TRIGGER tmp_r42_ignore_custom BEFORE INSERT ON events
    WHEN NEW.event_type = 'r42.ignored_ev'
    BEGIN SELECT RAISE(IGNORE); END;
  `);
  assert.equal(logEvent(dbIgnore, { eventType: 'r42.ignored_ev', actor: 'codex', payload: { ignored: true } }), 0);
  assert.equal(ignoreBusSeen.length, 0);

  await assert.rejects(
    () => createTrackedRoom(s, dbIgnore, { name: 'r42-ignore', projectDir: ignoreDir, goal: 'Ignore event insert gate' }),
    /ROOM_SCAFFOLD_EVENT_NOT_INSERTED/,
  );
  assert.equal(ignoreBusSeen.length, 0, 'RAISE(IGNORE) must NEVER publish phantom room.scaffolded to hubBus');
  assert.equal(countEvents(dbIgnore, 'room.scaffolded', { roomId: 'room_r42-ignore' }), 0);
  assert.equal(countMeta(dbIgnore, 'room_pending_scaffold:room_r42-ignore'), 1);
  dbIgnore.exec('DROP TRIGGER IF EXISTS tmp_r42_ignore_scaffold; DROP TRIGGER IF EXISTS tmp_r42_ignore_custom;');
  s.closeDb(dbIgnore);

  const dbIgnoreReopen = s.openDb(ignoreDbPath);
  getRoomStatus(dbIgnoreReopen, 'room_r42-ignore');
  assert.equal(countEvents(dbIgnoreReopen, 'room.scaffolded', { roomId: 'room_r42-ignore' }), 1);
  assert.equal(countMeta(dbIgnoreReopen, 'room_pending_scaffold:room_r42-ignore'), 0);
  offIgn();

  // 7. R41 P3: Empty .git inside an initialized parent git repo must NOT report git_initialized=true
  const parentRepoDir = s.mkProj('r42-parent-repo');
  const childRoomDir = path.join(parentRepoDir, 'r42-child-room');
  fs.mkdirSync(childRoomDir, { recursive: true });
  gitExec(parentRepoDir, ['init', '-b', 'main']);

  const dbGit = s.openDb(s.dbPath('r42-parent-git.db'));
  await withFsErrorOnce(
    s, 'mkdirSync', (p) => path.resolve(String(p)) === path.resolve(path.join(childRoomDir, 'inbox')),
    Object.assign(new Error('EBUSY child inbox pause'), { code: 'EBUSY' }),
    () => assert.rejects(
      () => createTrackedRoom(s, dbGit, { name: 'r42-child-room', projectDir: childRoomDir, goal: 'Parent repo false-positive guard', createGitRepo: true }),
      /EBUSY child inbox pause/,
    ),
  );
  origMkdir.call(fs, path.join(childRoomDir, '.git'), { recursive: true });
  getRoomStatus(dbGit, 'room_r42-child-room');
  assert.equal(JSON.parse(getMeta(dbGit, 'room_create_result:room_r42-child-room')).git_initialized, false, 'empty child .git inside parent git repo must report git_initialized=false');
  assert.equal(latestEventPayload(dbGit, 'room.scaffolded', 'room_r42-child-room').git_initialized, false);

  // 8. R41 P3: Same-stem different-extension cloned copies (analysis.db vs analysis.sqlite) use distinct isolated dirs
  const extSeedDbPath = s.dbPath('r42-ext-seed.db');
  s.closeDb(s.openDb(extSeedDbPath));
  const copyExt1Path = s.dbPath('analysis.db');
  const copyExt2Path = s.dbPath('analysis.sqlite');
  fs.copyFileSync(extSeedDbPath, copyExt1Path);
  fs.copyFileSync(extSeedDbPath, copyExt2Path);

  const dbAnalysisDb = s.openDb(copyExt1Path);
  const dbAnalysisSqlite = s.openDb(copyExt2Path);
  assert.equal(dbAnalysisDb.__collabHubIsClonedCopy, true);
  assert.equal(dbAnalysisSqlite.__collabHubIsClonedCopy, true);
  assert.notEqual(resolveIsolatedMemoryDir(dbAnalysisDb), resolveIsolatedMemoryDir(dbAnalysisSqlite));

  const n1 = writeMemoryNote(dbAnalysisDb, { project: 'shared-proj', slug: 'note-from-db', title: 'Note DB', content: 'analysis-db-body' });
  const n2 = writeMemoryNote(dbAnalysisSqlite, { project: 'shared-proj', slug: 'note-from-sqlite', title: 'Note SQLite', content: 'analysis-sqlite-body' });
  assert.ok(origRead(n1.file_path, 'utf8').includes('analysis-db-body'));
  assert.ok(origRead(n2.file_path, 'utf8').includes('analysis-sqlite-body'));
  assert.equal(countMeta(dbAnalysisDb, 'memory_note_pending_export:%', { like: true }), 0);
  assert.equal(countMeta(dbAnalysisSqlite, 'memory_note_pending_export:%', { like: true }), 0);
  flushPendingMemoryExports(dbAnalysisDb, { bestEffort: false });
  flushPendingMemoryExports(dbAnalysisSqlite, { bestEffort: false });
}));

test('v3.2 Codex Round 42/43 Adversarial Remediations (2 P1 + 4 P2 + 1 P3 Fixes)', () => withTestScope('collabhub-r43-', async (s) => {
  // 1. R42 P1-1: Independent DBs in the same process never cross-talk SSE streams or advance cursors
  const dbIsoA = s.openDb(s.dbPath('r43-iso-a.db'));
  const dbIsoB = s.openDb(s.dbPath('r43-iso-b.db'));
  const srvIsoA = await startDash(s, dbIsoA);
  const sseIsoA = srvIsoA.sse();
  await sseIsoA.waitConnected();

  logEvent(dbIsoB, { eventType: 'r43.b_ev1', actor: 'codex', payload: { b: 1 } });
  logEvent(dbIsoB, { eventType: 'r43.b_ev2', actor: 'codex', payload: { b: 2 } });
  await sleepMs(60);
  const bufIsoA = sseIsoA.buffer();
  assert.equal(bufIsoA.includes('r43.b_ev1'), false, 'DB B events must NEVER leak onto DB A SSE');
  assert.equal(bufIsoA.includes('r43.b_ev2'), false);
  assert.equal(bufIsoA.includes('id: e2-l0'), false);
  sseIsoA.close();

  assert.equal(logEvent(dbIsoA, { eventType: 'r43.a_ev1', actor: 'codex', payload: { a: 1 } }), 1);
  const aResume = (await srvIsoA.collectSse('r43.a_ev1', { lastEventId: 'e0-l0' })).raw;
  assert.ok(aResume.includes('id: e1-l0'));
  assert.equal(aResume.includes('r43.b_ev'), false);
  await srvIsoA.close();

  // 2. R42 P1-2: Rolled-back & RAISE(IGNORE) task.log must NEVER leak to RAM, hubBus, or SSE
  const dbTl = s.openDb(s.dbPath('r43-tasklog.db'));
  insertRawTask(dbTl, { taskId: 't_r43_log', projectDir: s.tmp.proj, member: 'codex', channel: 'desktop-native', title: 'Log TX', prompt: 'P' });
  const srvTl = await startDash(s, dbTl);
  const tlBusSeen = [];
  const offTl = s.onBus((ev) => { if (ev?.type === 'task.log' && ev?.task_id === 't_r43_log') tlBusSeen.push(ev); });
  const sseTl = srvTl.sse();
  await sseTl.waitConnected();

  dbTl.exec('BEGIN IMMEDIATE;');
  appendTaskLog('t_r43_log', 'stdout', 'rolled-back-secret-line', dbTl);
  dbTl.exec('ROLLBACK;');

  await withTempTrigger(
    dbTl, 'tmp_r43_ignore_tasklog',
    "BEFORE INSERT ON task_logs WHEN NEW.task_id = 't_r43_log' AND NEW.text = 'ignored-log-line' BEGIN SELECT RAISE(IGNORE); END;",
    () => appendTaskLog('t_r43_log', 'stdout', 'ignored-log-line', dbTl),
  );

  await sleepMs(40);
  assert.equal(tlBusSeen.length, 0, 'rolled-back and ignored task.log must NEVER reach hubBus');
  assert.equal(sseTl.buffer().includes('rolled-back-secret-line'), false);
  assert.equal(sseTl.buffer().includes('ignored-log-line'), false);
  assert.equal(sseTl.buffer().includes('id: e0-l1'), false);
  assert.equal(getTaskLogs('t_r43_log').logs.length, 0);
  assert.equal(countRows(dbTl, "SELECT COUNT(*) AS n FROM task_logs WHERE task_id = 't_r43_log'"), 0);

  appendTaskLog('t_r43_log', 'stdout', 'committed-real-log', dbTl);
  await sseTl.waitFor('committed-real-log', 2000);
  const tlSseBuf = sseTl.buffer();
  sseTl.close();
  assert.equal(tlBusSeen.length, 1);
  assert.equal(tlBusSeen[0].log_id, 1);
  assert.ok(tlSseBuf.includes('id: e0-l1'));
  assert.ok(tlSseBuf.includes('committed-real-log'));

  const tlResume = (await srvTl.collectSse('committed-real-log', { lastEventId: 'e0-l0' })).raw;
  assert.ok(tlResume.includes('id: e0-l1'));
  assert.ok(tlResume.includes('committed-real-log'));
  offTl();
  await srvTl.close();

  // 3. R42 P2-1: Cross-process event commit before local event never causes SSE resume gap
  const crossProcDbPath = s.dbPath('r43-cross-proc.db');
  const dbCrossMain = s.openDb(crossProcDbPath);
  const srvCross = await startDash(s, dbCrossMain);
  const sseCross = srvCross.sse();
  await sseCross.waitConnected();

  remoteLogEvents(s, crossProcDbPath, 'child-mem', [{ eventType: 'r43.child_ev1', actor: 'dsh', payload: { seq: 1 } }]);
  logEvent(dbCrossMain, { eventType: 'r43.local_ev2', actor: 'codex', payload: { seq: 2 } });
  await sseCross.waitFor('r43.local_ev2');
  const crossFrames = sseCross.frames().filter((x) => x.data.type === 'r43.child_ev1' || x.data.type === 'r43.local_ev2');
  sseCross.close();
  assert.deepEqual(crossFrames.map((x) => x.data.type), ['r43.child_ev1', 'r43.local_ev2']);
  assert.deepEqual(crossFrames.map((x) => x.sseId), ['e1-l0', 'e2-l0']);

  logEvent(dbCrossMain, { eventType: 'r43.local_ev3', actor: 'codex', payload: { seq: 3 } });
  const crossResume = (await srvCross.collectSse('r43.local_ev3', { lastEventId: 'e2-l0' })).raw;
  assert.ok(crossResume.includes('id: e3-l0'));
  assert.ok(crossResume.includes('r43.local_ev3'));
  await srvCross.close();

  // 4. R42 P2-2: Explicit bindDbCanonicalPath refreshes sibling connections on same DB
  const bindDbPath = s.dbPath('r43-bind.db');
  s.trackMem('r43-bind-upgrade');
  const seedBind = s.openDb(bindDbPath);
  delMeta(seedBind, 'db_canonical_path');
  s.closeDb(seedBind);

  const connA = s.openDb(bindDbPath);
  const connB = s.openDb(bindDbPath);
  assert.equal(connA.__collabHubOwnershipUnverified, true);
  assert.equal(connB.__collabHubOwnershipUnverified, true);
  bindDbCanonicalPath(connA);
  assert.equal(connA.__collabHubOwnershipUnverified, false);

  const bindFirst = writeMemoryNote(connA, { project: 'r43-bind-upgrade', slug: 'demo', title: 'Bind Demo', content: 'first-bound-body' });
  const bindSecond = writeMemoryNote(connB, { project: 'r43-bind-upgrade', slug: 'demo', title: 'Bind Demo', content: 'second-sibling-body' });
  assert.equal(connB.__collabHubOwnershipUnverified, false);
  assert.equal(bindFirst.file_path, bindSecond.file_path);
  assert.ok(bindSecond.file_path.startsWith(path.resolve(MEMORY_DIR)));
  assert.ok(readText(bindSecond.file_path).includes('second-sibling-body'));
  assert.equal(connB.prepare("SELECT content FROM memory_notes WHERE project = 'r43-bind-upgrade' AND slug = 'demo'").get().content, 'second-sibling-body');

  // 5. R42 P2-3: 18+ sibling relocations never evict true on-disk charter fingerprint
  const sibDbPath = s.dbPath('r43-sib18.db');
  const sibSharedDir = s.mkProj('r43-sib18-shared');
  const dbSib18 = s.openDb(sibDbPath);
  await withTempTrigger(
    dbSib18, 'tmp_r43_fail_sib_b',
    "BEFORE INSERT ON events WHEN NEW.event_type = 'room.scaffolded' AND json_extract(NEW.payload_json, '$.room_id') = 'room_r43-sib-b' BEGIN SELECT RAISE(ABORT, 'inject r43 sib b fail'); END;",
    async () => {
      dbSib18.exec('BEGIN IMMEDIATE;');
      await createTrackedRoom(s, dbSib18, { name: 'r43-sib-a', projectDir: sibSharedDir, goal: 'Original charter creator A', writeAgentPointers: true });
      await createTrackedRoom(s, dbSib18, { name: 'r43-sib-b', projectDir: sibSharedDir, goal: 'Retained pending B', writeAgentPointers: true });
      dbSib18.exec('COMMIT;');
      getRoomStatus(dbSib18, 'room_r43-sib-a');
      assert.equal(countMeta(dbSib18, 'room_pending_scaffold:room_r43-sib-b'), 1);
      await createTrackedRoom(s, dbSib18, { name: 'r43-sib-a', projectDir: s.mkProj('r43-sib-moved-a'), goal: 'A moved away', writeAgentPointers: true });
      for (let i = 1; i <= 18; i += 1) {
        const mName = `r43-sib-m${i}`;
        await createTrackedRoom(s, dbSib18, { name: mName, projectDir: sibSharedDir, goal: `Churn sibling ${i}`, writeAgentPointers: true });
        await createTrackedRoom(s, dbSib18, { name: mName, projectDir: s.mkProj(`r43-sib-moved-m${i}`), goal: `Churn sibling moved ${i}`, writeAgentPointers: true });
      }
    },
  );
  s.closeDb(dbSib18);

  const dbSib18Reopen = s.openDb(sibDbPath);
  assert.equal(getRoomStatus(dbSib18Reopen, 'room_r43-sib-b').scaffold_error, undefined);
  assert.equal(countMeta(dbSib18Reopen, 'room_pending_scaffold:room_r43-sib-b'), 0);
  assert.equal(countEvents(dbSib18Reopen, 'room.scaffolded', { roomId: 'room_r43-sib-b' }), 1);
  assert.equal(countMeta(dbSib18Reopen, 'room_accepted_scaffold:room_r43-sib-b:%', { like: true }), 0);

  // 6. R42 P2-4: RAISE(IGNORE) on room.created rolls back room, pending scaffold & files
  const ignCreatedDir = s.mkProj('r43-ign-created-dir');
  const dbIgnCreated = s.openDb(s.dbPath('r43-ign-created.db'));
  await withTempTrigger(
    dbIgnCreated, 'tmp_r43_ign_room_created',
    "BEFORE INSERT ON events WHEN NEW.event_type = 'room.created' AND json_extract(NEW.payload_json, '$.room_id') = 'room_r43-ign-created' BEGIN SELECT RAISE(IGNORE); END;",
    () => assert.rejects(
      () => createTrackedRoom(s, dbIgnCreated, { name: 'r43-ign-created', projectDir: ignCreatedDir, goal: 'Ignore room.created gate', writeAgentPointers: true }),
      /ROOM_CREATED_EVENT_NOT_INSERTED/,
    ),
  );
  assert.equal(countRows(dbIgnCreated, "SELECT COUNT(*) AS n FROM collab_rooms WHERE room_id = 'room_r43-ign-created'"), 0);
  assert.equal(countMeta(dbIgnCreated, 'room_pending_scaffold:room_r43-ign-created'), 0);
  assert.equal(countRows(dbIgnCreated, "SELECT COUNT(*) AS n FROM events WHERE json_extract(payload_json, '$.room_id') = 'room_r43-ign-created'"), 0);
  assert.equal(fs.existsSync(path.join(ignCreatedDir, 'COLLAB-ROOM.md')), false);

  // 7. R42 P3: Batch commit of 512 events drains linearly without O(n^2) re-sorting
  const dbPerf = s.openDb(s.dbPath('r43-perf.db'));
  const seenPerfIds = [];
  const offPerf = s.onBus((ev) => { if (ev?.type === 'r43.perf_batch') seenPerfIds.push(Number(ev.id || 0)); });
  dbPerf.exec('BEGIN IMMEDIATE;');
  for (let i = 0; i < 512; i += 1) logEvent(dbPerf, { eventType: 'r43.perf_batch', actor: 'codex', payload: { idx: i } });

  const origSort = Array.prototype.sort;
  let sortCalls = 0;
  let cmpCalls = 0;
  const restoreSort = s.patch(Array.prototype, 'sort', function instrumentedSort(cmp) {
    sortCalls += 1;
    if (typeof cmp !== 'function') return origSort.call(this);
    return origSort.call(this, (a, b) => { cmpCalls += 1; return cmp(a, b); });
  });
  try { dbPerf.exec('COMMIT;'); } finally { restoreSort(); }
  assert.equal(seenPerfIds.length, 512);
  for (let i = 1; i < seenPerfIds.length; i += 1) assert.ok(seenPerfIds[i] > seenPerfIds[i - 1], '512 batch events must deliver strictly ascending');
  assert.ok(cmpCalls < 5000, `expected O(n) drain comparisons < 5000, got ${cmpCalls} across ${sortCalls} sorts`);
  offPerf();
}));

test('v3.2 Codex Round 43/44 Adversarial Remediations (3 P1 + 3 P2 + 1 P3 Fixes)', () => withTestScope('collabhub-r44-', async (s) => {
  // 1. R43 P1-1: getTaskLogs & /api/tasks/logs isolate RAM cache per DB stream
  const dbLogA = s.openDb(s.dbPath('r44-log-a.db'));
  const dbLogB = s.openDb(s.dbPath('r44-log-b.db'));
  for (const d of [dbLogA, dbLogB]) {
    insertRawTask(d, { taskId: 't_r44_shared', projectDir: s.tmp.proj, member: 'codex', channel: 'desktop-native', title: 'Shared ID', prompt: 'P' });
  }
  appendTaskLog('t_r44_shared', 'stdout', 'only-in-db-b-secret', dbLogB);
  assert.deepEqual(getTaskLogs('t_r44_shared', dbLogA).logs, [], 'getTaskLogs(id, dbA) must NEVER return DB B RAM logs');
  assert.equal(getTaskLogs('t_r44_shared', dbLogB).logs.length, 1);
  assert.equal(getTaskLogs('t_r44_shared', dbLogB).logs[0].text, 'only-in-db-b-secret');

  const srvLogA = await startDash(s, dbLogA);
  const httpLogARes = await srvLogA.get('/api/tasks/logs?task_id=t_r44_shared');
  assert.equal(httpLogARes.status, 200);
  assert.deepEqual(httpLogARes.json.logs, []);
  await srvLogA.close();

  // 2. R43 P1-2: HTTP /api/tasks/logs & /api/tasks/:id never expose uncommitted/rolled-back logs
  for (const isMem of [false, true]) {
    const txLogDb = s.openDb(isMem ? ':memory:' : s.dbPath('r44-tx-logs.db'));
    insertRawTask(txLogDb, { taskId: 't_r44_tx_log', projectDir: s.tmp.proj, member: 'codex', channel: 'desktop-native', title: 'TX Log', prompt: 'P' });
    const srvTxLog = await startDash(s, txLogDb);

    txLogDb.exec('BEGIN IMMEDIATE;');
    appendTaskLog('t_r44_tx_log', 'stdout', 'draft-fixture', txLogDb);
    const midLogs = await srvTxLog.get('/api/tasks/logs?task_id=t_r44_tx_log');
    assert.equal(midLogs.status, 200);
    assert.deepEqual(midLogs.json.logs, [], `open TX draft-fixture must NOT leak on isMem=${isMem} /api/tasks/logs`);
    const midDetail = await srvTxLog.get('/api/tasks/t_r44_tx_log');
    assert.equal(midDetail.status, 200);
    assert.deepEqual(midDetail.json.live_logs.logs, [], `open TX draft-fixture must NOT leak on isMem=${isMem} /api/tasks/:id`);
    assert.deepEqual(getTaskLogs('t_r44_tx_log', txLogDb).logs, []);

    txLogDb.exec('ROLLBACK;');
    assert.deepEqual((await srvTxLog.get('/api/tasks/logs?task_id=t_r44_tx_log')).json.logs, []);

    appendTaskLog('t_r44_tx_log', 'stdout', 'committed-fixture', txLogDb);
    const postCommitDetail = await srvTxLog.get('/api/tasks/t_r44_tx_log');
    assert.equal(postCommitDetail.json.live_logs.logs.length, 1);
    assert.equal(postCommitDetail.json.live_logs.logs[0].text, 'committed-fixture');
    await srvTxLog.close();
  }

  // 3. R43 P1-3: Triggers & Webhooks ignore events from other DB streams
  const dbAutoA = s.openDb(s.dbPath('r44-auto-a.db'));
  const dbAutoB = s.openDb(s.dbPath('r44-auto-b.db'));
  const trgA = saveTrigger(dbAutoA, {
    triggerId: 'trg_r44_iso', name: 'R44 Cross DB Trigger', kind: 'event',
    action: 'validate_merge_queue', eventMatch: 'r44.auto_match', enabled: true,
  });
  await saveWebhook(dbAutoA, {
    webhookId: 'wh_r44_iso', name: 'R44 Cross DB Hook', url: 'https://example.invalid/r44-hook',
    events: ['r44.auto_match'], enabled: true,
  }, { validateUrl: async () => ({ pinnedAddress: '93.184.216.34' }) });

  let webhookQueriesOnA = 0;
  const origPrepA = dbAutoA.prepare.bind(dbAutoA);
  dbAutoA.prepare = function spyPrepA(sql) {
    if (String(sql).includes('FROM webhooks')) webhookQueriesOnA += 1;
    return origPrepA(sql);
  };
  const schedA = startTriggerScheduler(dbAutoA, { workspaceRoot: s.tmp.ws });
  const hookDispA = startWebhookDispatcher(dbAutoA, {});
  try {
    logEvent(dbAutoB, { eventType: 'r44.auto_match', actor: 'codex', payload: { source: 'dbB' } });
    await sleepMs(40);
    assert.equal(dbAutoA.prepare('SELECT run_count FROM automation_triggers WHERE trigger_id = ?').get(trgA.trigger_id).run_count, 0, 'DB B events must NEVER fire DB A triggers');
    assert.equal(webhookQueriesOnA, 0, 'DB B events must NEVER evaluate DB A webhooks');

    logEvent(dbAutoA, { eventType: 'r44.auto_match', actor: 'codex', payload: { source: 'dbA' } });
    await sleepMs(40);
    assert.equal(dbAutoA.prepare('SELECT run_count FROM automation_triggers WHERE trigger_id = ?').get(trgA.trigger_id).run_count, 1);
    assert.equal(webhookQueriesOnA >= 1, true);
  } finally {
    hookDispA.stop();
    schedA.stop();
  }

  // 4. R43 P2-1: Cross-process backlog > 2000 emits sync.reset before advancing cursor
  const capDbPath = s.dbPath('r44-cap2001.db');
  const dbCap = s.openDb(capDbPath);
  const srvCap = await startDash(s, dbCap);
  const sseCap = srvCap.sse();
  await sseCap.waitConnected();

  remoteBulkEvents(s, capDbPath, 'child-cap-mem', 'r44.child_bulk', 2001);
  assert.equal(logEvent(dbCap, { eventType: 'r44.after_2001', actor: 'codex', payload: { seq: 2002 } }), 2002);
  await sseCap.waitFor('r44.after_2001');
  const capFrames = sseCap.frames();
  sseCap.close();

  const resetIdx = capFrames.findIndex((f) => f.data.type === 'sync.reset' && f.data.reason === 'catchup_cap_exceeded');
  const afterIdx = capFrames.findIndex((f) => f.data.type === 'r44.after_2001');
  assert.ok(resetIdx !== -1, 'catchup > 2000 must emit sync.reset instead of silently skipping 2001');
  assert.equal(capFrames[resetIdx].sseId, 'e2001-l0');
  assert.ok(resetIdx < afterIdx);
  assert.equal(capFrames[afterIdx].sseId, 'e2002-l0');
  await srvCap.close();

  // 5. R43 P2-2: Re-entrant local write during startDbRelay remote replay queues behind remote batch
  const reentDbPath = s.dbPath('r44-relay-reent.db');
  const dbReent = s.openDb(reentDbPath);
  const srvReent = await startDash(s, dbReent);
  const sseReent = srvReent.sse();
  await sseReent.waitConnected();

  let didReent3 = false;
  const offReent = s.onBus((ev) => {
    if (ev?.type === 'r44.rem1' && ev?.remote_replayed && !didReent3) {
      didReent3 = true;
      logEvent(dbReent, { eventType: 'r44.reent3', actor: 'codex', payload: { seq: 3 } });
    }
  });
  remoteLogEvents(s, reentDbPath, 'child-reent-mem', [
    { eventType: 'r44.rem1', actor: 'dsh', payload: { s: 1 } },
    { eventType: 'r44.rem2', actor: 'dsh', payload: { s: 2 } },
  ], { inTx: true });
  await sseReent.waitFor('r44.reent3', 5000);
  const reentFrames = sseReent.frames().filter((f) => ['r44.rem1', 'r44.rem2', 'r44.reent3'].includes(f.data.type));
  sseReent.close();
  offReent();
  assert.deepEqual(reentFrames.map((f) => f.data.type), ['r44.rem1', 'r44.rem2', 'r44.reent3']);
  assert.deepEqual(reentFrames.map((f) => f.sseId), ['e1-l0', 'e2-l0', 'e3-l0']);

  logEvent(dbReent, { eventType: 'r44.ev4', actor: 'codex', payload: { s: 4 } });
  await srvReent.collectSse('r44.ev4', { lastEventId: 'e3-l0' });
  await srvReent.close();

  // 6. R43 P2-3: Two Dashboards on the same DB never duplicate remote replay
  const dupDashPath = s.dbPath('r44-two-dash.db');
  const dbTwoDash = s.openDb(dupDashPath);
  const dash1 = await startDash(s, dbTwoDash);
  const dash2 = await startDash(s, dbTwoDash);

  const busRemoteSeen = [];
  const offTwo = s.onBus((ev) => { if (ev?.type === 'r44.ext1' && ev?.remote_replayed) busRemoteSeen.push(ev); });
  const sseD1 = dash1.sse();
  await sseD1.waitConnected();

  remoteLogEvents(s, dupDashPath, 'child-two-dash-mem', [{ eventType: 'r44.ext1', actor: 'dsh', payload: { ext: 1 } }]);
  logEvent(dbTwoDash, { eventType: 'r44.loc2', actor: 'codex', payload: { loc: 2 } });
  logEvent(dbTwoDash, { eventType: 'r44.loc3', actor: 'codex', payload: { loc: 3 } });
  await sseD1.waitFor('r44.loc3');
  await sleepMs(600);
  const d1Frames = sseD1.frames().filter((f) => ['r44.ext1', 'r44.loc2', 'r44.loc3'].includes(f.data.type));
  sseD1.close();
  offTwo();
  assert.deepEqual(d1Frames.map((f) => f.data.type), ['r44.ext1', 'r44.loc2', 'r44.loc3']);
  assert.deepEqual(d1Frames.map((f) => f.sseId), ['e1-l0', 'e2-l0', 'e3-l0']);
  assert.equal(busRemoteSeen.length, 1, 'two Dashboards on one DB must emit remote event onto hubBus once');
  await dash2.close();
  await dash1.close();

  // 7. R43 P3: Moving completed room out with 0 pending siblings skips reading COLLAB-ROOM.md
  const sharedCompletedDir = s.mkProj('r44-completed-shared');
  const movedTargetDir = s.mkProj('r44-moved-target');
  const dbMove = s.openDb(s.dbPath('r44-no-pending-read.db'));
  await createTrackedRoom(s, dbMove, { name: 'r44-move-a', projectDir: sharedCompletedDir, goal: 'Completed A', writeAgentPointers: true });
  await createTrackedRoom(s, dbMove, { name: 'r44-move-b', projectDir: sharedCompletedDir, goal: 'Completed B', writeAgentPointers: true });
  assert.equal(countMeta(dbMove, 'room_pending_scaffold:%', { like: true }), 0);

  const charterFile = path.join(sharedCompletedDir, 'COLLAB-ROOM.md');
  writeText(charterFile, `# Custom Large Charter\n${'x'.repeat(65536)}\n`);
  const origRead = fs.readFileSync;
  let charterReadCount = 0;
  const rRead = s.patch(fs, 'readFileSync', (p, opt) => {
    if (path.resolve(String(p)) === path.resolve(charterFile)) charterReadCount += 1;
    return origRead.call(fs, p, opt);
  });
  try {
    await createTrackedRoom(s, dbMove, { name: 'r44-move-a', projectDir: movedTargetDir, goal: 'Moved A', writeAgentPointers: true });
  } finally { rRead(); }
  assert.equal(charterReadCount, 0, 'moving completed room when 0 siblings are pending must NOT read source COLLAB-ROOM.md');
}));

test('v3.2 Codex Round 44/45 Convergence & Token/Cache Quality Gates', () => withTestScope('collabhub-r45-', async (s) => {
  const nowIso = new Date().toISOString();

  // 1. R44 P1: ACTIVE_RUNS isolation across DB streams
  const dbRunA = s.openDb(s.dbPath('r45-run-a.db'));
  const dbRunB = s.openDb(s.dbPath('r45-run-b.db'));
  const cliCfg = { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000);'], prompt_mode: 'stdin', timeout_s: 30 };
  for (const d of [dbRunA, dbRunB]) {
    registerAgent(d, { agentId: 'slow-cli', name: 'Slow CLI', driver: 'generic-cli', roles: ['implementer', 'tester'], config: cliCfg });
    upsertMemberStatus(d, { member: 'slow-cli', channel: 'generic-cli', state: 'online', detail: 'ready' });
  }
  insertRawTask(dbRunA, { taskId: 't_r45_shared', projectDir: s.tmp.proj, member: 'codex', channel: 'desktop-native', title: 'DB A Task', prompt: 'P', now: nowIso });
  await dispatchBackgroundTask(dbRunB, {
    taskId: 't_r45_shared', member: 'slow-cli', role: 'implementer', projectDir: s.tmp.proj,
    title: 'DB B Live Subprocess', prompt: 'Hold', asyncRun: true, waitSec: 0,
  }, { workspaceRoot: s.tmp.ws });
  try {
    assert.equal(getTaskLogs('t_r45_shared', dbRunA).active, false, 'DB B live run must NOT make DB A active=true');
    assert.equal(getTaskLogs('t_r45_shared', dbRunB).active, true);
    await assert.rejects(() => cancelTask(dbRunA, 't_r45_shared', { reason: 'cancel A only' }), /no live abort handle/, 'DB A desktop-native task must NEVER hijack DB B ACTIVE_RUNS handle');
    await cancelTask(dbRunA, 't_r45_shared', { reason: 'force A only', force: true });
    assert.equal(dbRunA.prepare('SELECT state FROM tasks WHERE task_id = ?').get('t_r45_shared').state, 'cancelled');
    assert.equal(dbRunB.prepare('SELECT state FROM tasks WHERE task_id = ?').get('t_r45_shared').state, 'running');
    assert.equal(getTaskLogs('t_r45_shared', dbRunB).active, true, 'Cancelling DB A must NOT touch DB B ACTIVE_RUNS handle');
  } finally {
    try { await cancelTask(dbRunB, 't_r45_shared', { reason: 'cleanup B', force: true }); } catch {}
  }
  await sleepMs(80);

  // 2. R44 P2 + P3 + P3: :memory: lazy zero-copy TX, per-task completeness, closed DB fallback
  const memSnapDb = s.openDb(':memory:');
  insertRawTask(memSnapDb, { taskId: 't_quiet_mem', projectDir: s.tmp.proj, member: 'codex', channel: 'desktop-native', title: 'Quiet Task', prompt: 'P', now: nowIso });
  insertRawTask(memSnapDb, { taskId: 't_noisy_mem', projectDir: s.tmp.proj, member: 'codex', channel: 'desktop-native', title: 'Noisy Task', prompt: 'P', now: nowIso });
  appendTaskLog('t_quiet_mem', 'stdout', 'quiet-committed-log', memSnapDb);
  logEvent(memSnapDb, { taskId: 't_quiet_mem', eventType: 'r45.quiet_ev', actor: 'codex', payload: { ok: true } });

  memSnapDb.exec('BEGIN IMMEDIATE;');
  const insNoisyLog = memSnapDb.prepare('INSERT INTO task_logs (task_id, stream, text, created_at) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 2100; i += 1) insNoisyLog.run('t_noisy_mem', 'stdout', `noise-log-${i}`, nowIso);
  const insNoisyEv = memSnapDb.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < 250; i += 1) insNoisyEv.run('t_noisy_mem', 'r45.noise_ev', 'dsh', '{}', nowIso);
  memSnapDb.exec('COMMIT;');

  memSnapDb.exec('BEGIN IMMEDIATE;');
  memSnapDb.prepare('SELECT COUNT(*) AS c FROM tasks').get();
  assert.equal(memSnapDb.__memCommittedSnapshot, null, 'read-only/empty :memory: TX must skip snapshot capture');
  assert.equal(getCommittedMemorySnapshot(memSnapDb).getTask('t_quiet_mem').task_id, 't_quiet_mem');
  assert.equal(memSnapDb.__memCommittedSnapshot, null, 'read-only :memory: TX stays zero-copy');
  memSnapDb.exec('COMMIT;');

  const srvMem = await startDash(s, memSnapDb);
  memSnapDb.exec('BEGIN IMMEDIATE;');
  appendTaskLog('t_quiet_mem', 'stdout', 'quiet-uncommitted-draft', memSnapDb);
  assert.ok(memSnapDb.__memCommittedSnapshot, 'first write inside :memory: TX captures pre-TX committed snapshot');
  const quietDetail = await srvMem.get('/api/tasks/t_quiet_mem');
  assert.equal(quietDetail.status, 200);
  assert.equal(quietDetail.json.events.length, 1);
  assert.equal(quietDetail.json.events[0].event_type, 'r45.quiet_ev');
  assert.deepEqual(quietDetail.json.live_logs.logs.map((l) => l.text), ['quiet-committed-log']);
  memSnapDb.exec('ROLLBACK;');
  await srvMem.close();

  const closedDb = s.openDb(s.dbPath('r45-closed.db'));
  insertRawTask(closedDb, { taskId: 't_r45_closed', projectDir: s.tmp.proj, member: 'codex', channel: 'desktop-native', title: 'Closed DB Task', prompt: 'P', now: nowIso });
  appendTaskLog('t_r45_closed', 'stdout', 'ram-log-before-close', closedDb);
  s.closeDb(closedDb);
  assert.equal(getCommittedMemorySnapshot(closedDb), null);
  assert.deepEqual(getTaskLogs('t_r45_closed', closedDb).logs.map((l) => l.text), ['ram-log-before-close']);

  // 3. R44 P2 x 3: 2nd Dashboard init, >2000 hubBus continuity, re-entrant hubBus 1,2,3 order, catchup failure sync.reset
  const d2DbPath = s.dbPath('r45-d2-init.db');
  const dbD2 = s.openDb(d2DbPath);
  const dashA = await startDash(s, dbD2);
  const sseD2 = dashA.sse();
  await sseD2.waitConnected();
  const seenExt1Bus = [];
  const offD2 = s.onBus((ev) => { if (ev?.type === 'r45.ext1' && ev?.remote_replayed) seenExt1Bus.push(ev.id); });

  remoteLogEvents(s, d2DbPath, 'r45-d2-mem', [{ eventType: 'r45.ext1', actor: 'dsh', payload: { ext: 1 } }]);
  const dashB = await startDash(s, dbD2);
  await sseD2.waitFor('r45.ext1', 5000);
  await sleepMs(550);
  sseD2.close();
  offD2();
  assert.equal(seenExt1Bus.length, 1, '2nd Dashboard init must NEVER suppress D1 hubBus automation delivery of remote ev1');
  await dashB.close();
  await dashA.close();

  const capBusPath = s.dbPath('r45-cap-hubbus.db');
  const dbCapBus = s.openDb(capBusPath);
  const srvCapBus = await startDash(s, dbCapBus);
  const sseCapBus = srvCapBus.sse();
  await sseCapBus.waitConnected();
  const capBusIds = [];
  const offCapBus = s.onBus((ev) => { if (ev?.type === 'r45.cap_ev' && ev?.remote_replayed) capBusIds.push(Number(ev.id)); });
  remoteBulkEvents(s, capBusPath, 'r45-cap-mem', 'r45.cap_ev', 2001);
  logEvent(dbCapBus, { eventType: 'r45.after_2001', actor: 'codex', payload: { ok: true } });
  await sseCapBus.waitFor('r45.after_2001', 5000);
  sseCapBus.close();
  offCapBus();
  assert.equal(capBusIds.length, 2001, 'hubBus automation stream must receive all 2001 remote events without skipping 2001');
  assert.equal(capBusIds[2000], 2001);
  await srvCapBus.close();

  const ordDbPath = s.dbPath('r45-hubbus-order.db');
  const dbOrd = s.openDb(ordDbPath);
  const srvOrd = await startDash(s, dbOrd);
  const sseOrd = srvOrd.sse();
  await sseOrd.waitConnected();
  const hubBusOrder = [];
  let didLocal3 = false;
  const offOrd = s.onBus((ev) => {
    if (['r45.rem1', 'r45.rem2', 'r45.local3'].includes(ev?.type)) {
      hubBusOrder.push(ev.type);
      if (ev.type === 'r45.rem1' && ev?.remote_replayed && !didLocal3) {
        didLocal3 = true;
        logEvent(dbOrd, { eventType: 'r45.local3', actor: 'codex', payload: { seq: 3 } });
      }
    }
  });
  remoteLogEvents(s, ordDbPath, 'r45-ord-mem', [
    { eventType: 'r45.rem1', actor: 'dsh', payload: { s: 1 } },
    { eventType: 'r45.rem2', actor: 'dsh', payload: { s: 2 } },
  ], { inTx: true });
  await sseOrd.waitFor('r45.local3', 5000);
  sseOrd.close();
  offOrd();
  assert.deepEqual(hubBusOrder, ['r45.rem1', 'r45.rem2', 'r45.local3']);
  await srvOrd.close();

  const srvMemGap = await startDash(s, memSnapDb);
  const sseMemGap = srvMemGap.sse();
  await sseMemGap.waitConnected();
  const gapStreamKey = getBusStreamKey(memSnapDb);
  memSnapDb.exec('BEGIN IMMEDIATE;');
  hubBus.publish('r45.gap_jump', {
    id: 9999, type: 'r45.gap_jump', actor: 'codex', payload: {}, created_at: nowIso, [DB_STREAM_KEY_SYM]: gapStreamKey,
  });
  memSnapDb.exec('ROLLBACK;');
  const gapText = await sseMemGap.waitFor('r45.gap_jump', 3000);
  sseMemGap.close();
  const gapResetIdx = gapText.indexOf('"type":"sync.reset"');
  const gapJumpIdx = gapText.indexOf('"type":"r45.gap_jump"');
  assert.ok(gapResetIdx !== -1 && gapResetIdx < gapJumpIdx, 'failed catchup must emit sync.reset before next event');
  await srvMemGap.close();

  // 4. R44 P2: Unified SSE client handles sync.reset cleanly
  assert.match(readText(path.join(process.cwd(), 'web', 'src', 'lib', 'sseClient.ts')), /if \(evtType === 'sync\.reset'\)/);

  // 5. Track B + C: Fine-grained routing, prompt-cache prefix stability, compact MCP JSON & cache-hit telemetry
  const cacheDb = s.openDb(':memory:');
  const projBase = path.basename(s.tmp.proj);
  saveIncidentLesson(cacheDb, { project: projBase, member: 'dsh', role: 'implementer', errorCode: 'E_STABLE', pattern: 'sample race on shared rows', guardrail: 'Use atomic compare-and-set on shared rows.' });
  saveIncidentLesson(cacheDb, { project: projBase, member: 'dsh', role: 'implementer', errorCode: 'E_STABLE_DUP', pattern: 'duplicate lesson whitespace variance', guardrail: 'Use   atomic compare-and-set on shared rows.' });
  writeMemoryNote(cacheDb, { project: projBase, slug: 'arch', title: 'Arch Note', content: 'Cache stable rules first.', memoryDir: path.join(s.tmp.root, 'cache-mem') });
  upsertExplorationNode(cacheDb, { missionId: 'mis_cache', project: projBase, kind: 'goal', title: 'Cache Goal' });

  const pack1 = buildHandoffPack(cacheDb, { projectDir: s.tmp.proj, targetMember: 'codex', workspaceRoot: s.tmp.ws, extraRoots: [s.tmp.wts] });
  insertRawTask(cacheDb, { taskId: 't_volatile_1', projectDir: s.tmp.proj, member: 'codex', channel: 'desktop-native', title: 'Volatile Task', prompt: 'P', state: 'completed', now: nowIso });
  const pack2 = buildHandoffPack(cacheDb, { projectDir: s.tmp.proj, targetMember: 'codex', workspaceRoot: s.tmp.ws, extraRoots: [s.tmp.wts] });
  assert.equal(pack1.cache_prefix_sha256, pack2.cache_prefix_sha256, 'volatile task changes must NOT invalidate stable prefix hash');
  assert.ok(pack1.estimated_tokens > 0 && pack1.stable_prefix_tokens > 0);
  assert.ok(pack1.markdown.indexOf('## Key Project Memory Notes') < pack1.markdown.indexOf('## Recent Tasks'));

  let capturedPrompt = '';
  insertRawTask(cacheDb, {
    taskId: 't_up_cache', projectDir: s.tmp.proj, role: 'researcher', title: 'Upstream', prompt: 'U',
    state: 'completed', resultText: 'Line1\n\n\n\nBearer abcdef123456', now: nowIso,
  });
  upsertMemberStatus(cacheDb, { member: 'dsh', channel: 'dsh-baton', state: 'online', detail: 'ok' });
  await dispatchBackgroundTask(cacheDb, {
    taskId: 't_down_cache', member: 'dsh', role: 'implementer', projectDir: s.tmp.proj,
    title: 'Downstream cached task', prompt: 'Execute target verification',
    dependsOn: ['t_up_cache'], autoInjectContext: true, injectGuardrails: true, injectGraphContext: true, missionId: 'mis_cache',
  }, {
    workspaceRoot: s.tmp.ws, extraRoots: [s.tmp.wts],
    callBaton: async (_tool, args) => { capturedPrompt = String(args?.message || ''); return { run_id: 'hrun-cache-order' }; },
  });
  const idxGuard = capturedPrompt.indexOf('[LEARNED RUNTIME GUARDRAILS');
  const idxGraph = capturedPrompt.indexOf('[Dual-Graph Distilled Context');
  const idxUp = capturedPrompt.indexOf('[Upstream Verified Context]');
  const idxCur = capturedPrompt.indexOf('[Current Task]');
  assert.ok(idxGuard >= 0 && idxGuard < idxGraph && idxGraph < idxUp && idxUp < idxCur, 'prompt blocks must order static-to-volatile for KV cache hits');
  assert.ok(!capturedPrompt.includes('abcdef123456') && capturedPrompt.includes('[REDACTED]'));

  const compactMcp = await callMcpTool(cacheDb, 'collab_usage', { action: 'summary', include_local_scan: false }, { id: 45 });
  assert.equal(compactMcp.result.content[0].text.includes('\n'), false, 'MCP tool JSON output defaults to compact single-line serialization');
  assert.equal(JSON.parse(compactMcp.result.content[0].text).privacy_note, 'metadata_only_no_prompts');

  const fakeHome = path.join(s.tmp.root, 'fake-home');
  const claudeDir = s.mkDir('fake-home', '.claude', 'projects', 'demo');
  const codexDir = s.mkDir('fake-home', '.codex', 'sessions', '2026');
  writeText(path.join(claudeDir, 'c.jsonl'), `${JSON.stringify({
    timestamp: nowIso,
    message: { model: 'claude-sonnet-4-20250514', usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 3000, cache_creation_input_tokens: 1000 } },
  })}\n`);
  writeText(path.join(codexDir, 'x.jsonl'), `${JSON.stringify({
    timestamp: nowIso,
    payload: { model: 'gpt-5-codex', info: { last_token_usage: { input_tokens: 2000, output_tokens: 300, reasoning_output_tokens: 900, cached_input_tokens: 1000 } } },
  })}\n`);

  const usageSnap = getLiveAgentUsage(cacheDb, { homedir: fakeHome, includeLocalScan: true, cacheTtlMs: 0 });
  const claudeUsage = usageSnap.agents.find((a) => a.agent_id === 'claude-code');
  const codexUsage = usageSnap.agents.find((a) => a.agent_id === 'codex');
  assert.equal(claudeUsage.cache_hit_rate_pct, 60.0);
  assert.equal(codexUsage.cached_tokens, 1000, 'Codex cached_tokens must NOT conflate reasoning_output_tokens');
  assert.equal(codexUsage.cache_hit_rate_pct, 50.0);
  assert.ok(usageSnap.totals.est_cache_savings_usd_7d > 0);

  const telBefore = computeAgentTelemetry(cacheDb, { days: 30 });
  insertRawTask(cacheDb, {
    taskId: 't_tel_cache_inv', projectDir: s.tmp.proj, member: 'claude', role: 'reviewer', channel: 'desktop-native',
    title: 'T', prompt: 'P', state: 'completed',
    evidenceJson: JSON.stringify({ usage: { input_tokens: 400, output_tokens: 100, cache_read_input_tokens: 1600 } }), now: nowIso,
  });
  const telAfter = computeAgentTelemetry(cacheDb, { days: 30 });
  assert.equal(telAfter.total_tasks, telBefore.total_tasks + 1, 'computeAgentTelemetry cache must invalidate immediately on write');
  assert.equal(telAfter.agents.claude.cache_hit_rate_pct, 80.0);
}));

test('v3.2 Usage-Driven Extensions, Token/Cache Audit, TOON, A2A, OTLP & Round 45 Hardening', () => withTestScope('collabhub-r46-', async (s) => {
  const { tmp } = s;
  const nowIso = new Date().toISOString();
  const db = s.openDb(':memory:');

  // 1. R45 P1: :memory: multi-statement SQL inside transaction snapshot + rollback
  db.exec('BEGIN IMMEDIATE;');
  db.exec("SELECT 1; INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at) VALUES ('t_r45_multi', 'p', 'codex', 'implementer', 'desktop-native', 'T', 'P', 'running', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');");
  assert.equal(getCommittedMemorySnapshot(db).getTask('t_r45_multi'), null, 'multi-statement SELECT;INSERT inside :memory: tx must snapshot BEFORE write');
  db.exec('ROLLBACK;');
  assert.equal(db.prepare("SELECT task_id FROM tasks WHERE task_id = 't_r45_multi'").get(), undefined, 'multi-statement SELECT;INSERT inside :memory: tx must roll back cleanly');

  // 2. R45 P1+P2: Handoff Pack scoping, memory body fallback + slug dedupe, UTF-8 byte cap & TOON format
  createApprovalRequest(db, { actionType: 'task_dispatch', actor: 'agy', member: 'codex', projectDir: tmp.otherProj, summary: 'Unrelated project approval must not leak', riskLevel: 'high' });
  createApprovalRequest(db, { actionType: 'task_dispatch', actor: 'agy', member: 'codex', projectDir: null, summary: 'Global approval should stay visible', riskLevel: 'medium' });
  const isoMemDir = path.join(tmp.root, 'iso-mem');
  for (const [slug, content] of [['alpha-note', 'First distinct body payload A.'], ['beta-note', 'Second distinct body payload B.']]) {
    writeMemoryNote(db, { project: path.basename(tmp.proj), slug, title: 'Shared Heading', content, memoryDir: isoMemDir });
  }

  const mdPack = buildHandoffPack(db, { projectDir: tmp.proj, targetMember: 'codex', maxBytes: 2400, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
  assert.equal(mdPack.git_branch, null, 'non-git folder returns null branch cleanly');
  assert.equal(mdPack.summary.pending_approvals, 1, 'pendingApprovals must exclude unrelated project approvals');
  assert.ok(mdPack.markdown.includes('Global approval should stay visible'));
  assert.ok(!mdPack.markdown.includes('Unrelated project approval'));
  assert.ok(mdPack.markdown.includes('alpha-note') && mdPack.markdown.includes('beta-note'));
  assert.ok(mdPack.bytes <= 2400, `Handoff pack bytes (${mdPack.bytes}) must stay within maxBytes=2400`);
  assert.ok(mdPack.stable_prefix_tokens <= mdPack.estimated_tokens);

  const toonPack = buildHandoffPack(db, { projectDir: tmp.proj, targetMember: 'codex', format: 'toon', workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
  assert.equal(toonPack.format, 'toon');
  assert.ok(toonPack.toon_savings && typeof toonPack.toon_savings.saved_pct === 'number');
  assert.ok(toonPack.markdown.includes('memory_notes[2]{slug,title,preview}:'));

  // 3. R45 P2: autoInjectContext preserves repeated JSON closing braces without stripping
  upsertMemberStatus(db, { member: 'dsh', channel: 'dsh-baton', state: 'online', detail: 'ok' });
  const jsonUpstream = '{\n  "outer": {\n    "value": 1\n  },\n  "second": {\n    "value": 2\n  }\n}';
  insertRawTask(db, { taskId: 't_json_up', projectDir: tmp.proj, role: 'researcher', title: 'JSON Up', prompt: 'U', state: 'completed', resultText: jsonUpstream, now: nowIso });
  let capturedJsonPrompt = '';
  await dispatchBackgroundTask(db, {
    taskId: 't_json_down', member: 'dsh', role: 'implementer', projectDir: tmp.proj,
    title: 'Consume JSON upstream', prompt: 'Parse JSON safely', dependsOn: ['t_json_up'], autoInjectContext: true,
  }, {
    workspaceRoot: tmp.ws, extraRoots: [tmp.wts],
    callBaton: async (_tool, args) => { capturedJsonPrompt = String(args?.message || ''); return { run_id: 'hrun-json-preserve' }; },
  });
  assert.ok(capturedJsonPrompt.includes(jsonUpstream), 'Structured JSON closing braces must not be deduplicated away');

  // 4. R45 P2: Codex duplicate total_token_usage dedupe, unrounded float summation, and per-model task pricing
  const fakeHome = path.join(tmp.root, 'usage-home');
  const claudeDir = s.mkDir('usage-home', '.claude', 'projects', 'p1');
  const codexDir = s.mkDir('usage-home', '.codex', 'sessions', '2026');
  const dupCodexEvent = JSON.stringify({
    timestamp: nowIso,
    payload: {
      model: 'gpt-5-codex',
      info: {
        last_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 60, total_tokens: 110 },
        total_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 60, total_tokens: 110 },
      },
    },
  });
  writeText(path.join(codexDir, 'dup.jsonl'), `${dupCodexEvent}\n${dupCodexEvent}\n`);
  const tinyClaudeTurn = JSON.stringify({
    timestamp: nowIso,
    message: { model: 'claude-haiku-3-5', usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 10 } },
  });
  writeText(path.join(claudeDir, 'tiny.jsonl'), `${Array(200).fill(tinyClaudeTurn).join('\n')}\n`);

  insertRawTask(db, {
    taskId: 't_opus_run', projectDir: tmp.proj, member: 'codex', channel: 'desktop-native',
    title: 'Opus Task', prompt: 'PROMPT_SHOULD_NEVER_LEAK', state: 'completed',
    evidenceJson: JSON.stringify({ model: 'claude-opus-4', usage: { input_tokens: 10000, output_tokens: 1000 } }), now: nowIso,
  });
  insertRawTask(db, {
    taskId: 't_ollama_run', projectDir: tmp.proj, member: 'codex', channel: 'desktop-native',
    title: 'Local Task', prompt: 'P', state: 'completed',
    evidenceJson: JSON.stringify({ model: 'ollama/qwen2.5', usage: { input_tokens: 10000, output_tokens: 1000 } }), now: nowIso,
  });

  const liveSnap = getLiveAgentUsage(db, { homedir: fakeHome, includeLocalScan: true, cacheTtlMs: 0 });
  const codexRow = liveSnap.agents.find((a) => a.agent_id === 'codex');
  const claudeCodeRow = liveSnap.agents.find((a) => a.agent_id === 'claude-code');
  assert.equal(codexRow.input_tokens, 20100, 'Codex duplicate cumulative snapshot must count 100 once + 20000 task tokens');
  assert.equal(codexRow.cached_tokens, 60);
  assert.ok(codexRow.est_cost_usd_7d > 0.20, `Task ledger must price Opus run at Opus rates (~0.225), got ${codexRow.est_cost_usd_7d}`);
  assert.ok(claudeCodeRow.est_cost_usd_7d > 0.004, `200 tiny Haiku turns must retain unrounded precision (>0.004), got ${claudeCodeRow.est_cost_usd_7d}`);

  // 5. Role aliases + Channel-Project auth denial persistence & cooldown clear cleanup
  for (const [alias, expected] of [['architect', 'planner'], ['UX', 'implementer'], ['copywriter', 'synthesizer']]) {
    assert.equal(normalizeRole(alias), expected);
  }
  upsertMemberStatus(db, { member: 'claude', channel: 'claude-cli', state: 'online', detail: 'CLI online' });
  recordChannelProjectAuthDenied(db, { member: 'claude', channel: 'claude-cli', projectDir: tmp.proj });
  assert.equal(isChannelProjectAuthDenied(db, { member: 'claude', channel: 'claude-cli', projectDir: tmp.proj }), true);

  const deniedPlan = planDispatch(db, { role: 'architect', projectDir: tmp.proj });
  assert.equal(deniedPlan.role, 'planner');
  assert.ok(deniedPlan.skipped.some((x) => x.member === 'claude' && x.reason === 'channel_project_not_authorized'));
  assert.ok(planDispatch(db, { role: 'architect', projectDir: tmp.otherProj }).candidates.some((c) => c.member === 'claude'), 'Auth denial for proj must not block unrelated otherProj');

  clearMemberCooldown(db, 'claude');
  assert.equal(isChannelProjectAuthDenied(db, { member: 'claude', channel: 'claude-cli', projectDir: tmp.proj }), false);

  // 6. Selective planWorkOrder + spec-kit contract
  for (const [member, channel] of [['codex', 'desktop-native'], ['agy', 'desktop-native'], ['muse', 'tailnet-relay']]) {
    upsertMemberStatus(db, { member, channel, state: 'online', detail: 'ok' });
  }
  const membersNow = db.prepare('SELECT * FROM member_status').all().map((r) => ({ ...r, roles: ['planner', 'implementer', 'reviewer', 'tester', 'researcher', 'synthesizer'] }));

  const focusedWo = planWorkOrder(membersNow, { goal: 'Fix SQLite lock contention in db.mjs', projectDir: tmp.proj, strategy: 'balanced' });
  assert.equal(focusedWo.summary.activated_items, 1);
  assert.equal(focusedWo.summary.saved_unneeded_lanes, 4);
  assert.equal(focusedWo.work_items[0].lane, 'backend_core');
  assert.equal(focusedWo.work_items[0].sub_lane, 'concurrency_tx');
  assert.equal(focusedWo.work_items[0].isolation_mode, 'worktree');
  assert.notEqual(focusedWo.work_items[0].adversarial_reviewer, focusedWo.work_items[0].primary_member);
  assert.equal(focusedWo.spec_contract.schema, 'spec-kit/v1');
  assert.equal(focusedWo.spec_contract.execution_waves.length, 3);
  assert.equal(focusedWo.spec_contract.acceptance_checklist.length, 1);

  assert.ok(planWorkOrder(membersNow, { goal: 'Build dashboard CSS visual contrast, SQLite DB API endpoint, bilingual copywriting docs, and run Linux WSL test suite', projectDir: tmp.proj }).summary.activated_lanes >= 4);

  // 7. Compact collab_roster vs full & profiles + Token Efficiency Audit
  assert.equal(getToolsForProfile('core').length, 16);
  assert.equal(getToolsForProfile('cockpit').length, 36);
  assert.equal(getToolsForProfile('full').length, 57);
  assert.equal(getToolsForProfile('core', []).length, 0);

  const rosterCompact = await handleToolCall(db, 'collab_roster', {});
  const rosterFull = await handleToolCall(db, 'collab_roster', { detail: 'full' });
  assert.equal(rosterCompact.detail, 'compact');
  assert.equal(rosterFull.detail, 'full');
  assert.ok(Buffer.byteLength(JSON.stringify(rosterCompact), 'utf8') < Buffer.byteLength(JSON.stringify(rosterFull), 'utf8'));

  recordMcpClientActivity(db, { clientId: 'heavy-full-client', clientName: 'Heavy Client', profile: 'full', toolName: 'collab_roster', bytesIn: 400, bytesOut: 28000 });
  for (let i = 0; i < 12; i += 1) {
    recordMcpClientActivity(db, { clientId: 'heavy-full-client', clientName: 'Heavy Client', profile: 'full', toolName: 'collab_graph', bytesIn: 400, bytesOut: 16000, isError: i < 4 });
  }
  const auditRes = await handleToolCall(db, 'collab_usage', { action: 'audit', include_local_scan: false });
  assert.ok(['A', 'B', 'C', 'D', 'cold'].includes(auditRes.overall_grade));
  assert.ok(auditRes.mcp_efficiency.avg_tokens_per_mcp_call > 1500);
  assert.ok(auditRes.bloat_alerts.some((b) => b.kind === 'high_mcp_payload_density'));
  assert.ok(auditRes.recommendations.length >= 1);

  // 8. TOON encoder & MCP _format=toon
  const toonSample = {
    tasks: [
      { task_id: 't1', member: 'codex', state: 'completed', tokens: 1200 },
      { task_id: 't2', member: 'claude', state: 'completed', tokens: 900 },
      { task_id: 't3', member: 'dsh', state: 'completed', tokens: 500 },
      { task_id: 't4', member: 'muse', state: 'completed', tokens: 800 },
    ],
  };
  assert.ok(encodeToon(toonSample).includes('tasks[4]{task_id,member,state,tokens}:'));
  const toonSav = estimateToonSavings(toonSample);
  assert.ok(toonSav.saved_pct > 20, `Expected >20% byte savings on tabular TOON, got ${toonSav.saved_pct}%`);
  const quotedCheck = encodeToon({ empty: '', spaced: ' a ', numStr: '123', neg: '-flag', colon: 'k:v' });
  assert.ok(quotedCheck.includes('empty: ""') && quotedCheck.includes('numStr: "123"') && quotedCheck.includes('colon: "k:v"'));

  const mcpToonResp = await callMcpTool(db, 'collab_tasks', { limit: 5, _format: 'toon' }, { id: 99 });
  assert.ok(mcpToonResp.result.content[0].text.includes('tasks[4]:'));
  assert.equal(Array.isArray(mcpToonResp.result.structuredContent.tasks), true);

  const mcpPlanToonResp = await callMcpTool(db, 'collab_plan', { role: 'architect', prompt: 'Fix SQLite lock contention', work_order: true, _format: 'toon' }, { id: 100 });
  assert.ok(mcpPlanToonResp.result.content[0].text.includes('acceptance_checklist[1]{item_id,lane,owner,reviewer,gate}:'));
  assert.equal(mcpPlanToonResp.result.structuredContent.role, 'planner');

  // 9. A2A Agent Card + OTLP GenAI Traces + HTTP Work-Order TOON + ETag (304) & gzip cache
  const cardUnit = buildA2AAgentCard(db, { baseUrl: 'http://127.0.0.1:5290' });
  assert.equal(cardUnit.protocolVersion, '1.0');
  assert.ok(cardUnit.skills.length >= 6);
  const traceUnit = exportOtlpGenAiTraces(db, { limit: 10 });
  assert.ok(!JSON.stringify(traceUnit).includes('PROMPT_SHOULD_NEVER_LEAK'), 'OTLP trace export must NEVER include prompts');
  assert.equal(traceUnit.summary.span_count, 4);
  assert.equal((await handleToolCall(db, 'collab_usage', { action: 'traces', limit: 10 })).summary.span_count, 4);

  const srv = await s.startServer(db, { autoPoller: false });
  const a2aRes = await srv.raw('/.well-known/agent-card.json');
  assert.equal(a2aRes.status, 200);
  assert.equal(a2aRes.json.protocolVersion, '1.0');
  assert.equal(a2aRes.json.supportedInterfaces[0].url, `http://127.0.0.1:${srv.port}/mcp`);
  assert.ok(!a2aRes.text.includes(tmp.root));

  const legacyA2aRes = await srv.raw('/.well-known/agent.json', { method: 'HEAD' });
  assert.equal(legacyA2aRes.status, 200);
  assert.equal(legacyA2aRes.raw.length, 0);

  const otlpHttp = await srv.raw('/api/traces/otlp?limit=5');
  assert.equal(otlpHttp.status, 200);
  assert.equal(otlpHttp.json.resourceSpans[0].scopeSpans[0].spans.length, 4);

  const woToonHttp = await srv.raw('/api/route/work-order?goal=Fix%20SQLite%20lock&format=toon');
  assert.equal(woToonHttp.status, 200);
  assert.equal(woToonHttp.headers['x-collabhub-format'], 'toon');

  const auditHttp = await srv.raw('/api/usage/audit?local=0');
  assert.equal(auditHttp.status, 200);
  assert.ok(['A', 'B', 'C', 'D', 'cold'].includes(auditHttp.json.overall_grade));

  const gzRes = await srv.raw('/assets/demo-fleet.js', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  assert.equal(gzRes.headers.vary, 'Accept-Encoding');
  assert.ok(gzRes.headers.etag);
  assert.equal(zlib.gunzipSync(gzRes.raw).toString('utf8'), readText(path.join(process.cwd(), 'src', 'demo-fleet.mjs')));

  const notModRes = await srv.raw('/assets/demo-fleet.js', { headers: { 'If-None-Match': gzRes.headers.etag } });
  assert.equal(notModRes.status, 304);
  assert.equal(notModRes.raw.length, 0);
}));

test('v3.2 Every-Session Lifecycle Hooks, Workspace Bootstrap & 16 Superpowers/Gstack/GSD Recipes', () => withTestScope('collabhub-hooks-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');

  // 1. Idempotent workspace bootstrap + 20 recipes + default brakes + triggers + isolated repo-map memory
  const isoBootMem = path.join(tmp.root, 'boot-mem');
  const boot1 = bootstrapWorkspace(db, { workspaceRoot: tmp.ws, projectDirs: [tmp.proj], memoryDir: isoBootMem });
  assert.equal(boot1.recipes_total, 20, 'Must seed all 20 built-in Superpowers/Gstack/GSD/Anti-Slop recipes');
  assert.equal(boot1.projects_scanned, 1);
  assert.ok(boot1.total_assets_scanned > 0, 'Must populate Dual-Graph asset_nodes from repo scan');
  assert.equal(boot1.brakes_added, 3);
  assert.equal(boot1.triggers_added, 3);
  assert.equal(boot1.memories_seeded, 1);
  assert.ok(fs.existsSync(path.join(isoBootMem, path.basename(tmp.proj), 'repo-map-index.md')));

  const boot2 = bootstrapWorkspace(db, { workspaceRoot: tmp.ws, projectDirs: [tmp.proj], memoryDir: isoBootMem });
  assert.equal(boot2.brakes_added, 0, 'Repeated bootstrap must be strictly idempotent on brakes');
  assert.equal(boot2.triggers_added, 0, 'Repeated bootstrap must be strictly idempotent on triggers');
  assert.equal(boot2.memories_seeded, 0, 'Repeated bootstrap must not duplicate repo-map-index memory note');

  // 2. buildSessionBrief + Antigravity/Claude SessionStart, PostToolUse & Stop fail-open hooks
  saveIncidentLesson(db, { project: path.basename(tmp.proj), member: 'dsh', role: 'tester', errorCode: 'E_HOOK_TEST', pattern: 'sample race test', guardrail: 'Always isolate temp root in test fixtures.' });
  upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', detail: 'ok' });

  const briefRes = buildSessionBrief(db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, client: 'antigravity' });
  assert.ok(briefRes.chars > 80 && briefRes.chars <= 1100);
  assertIncludesAll(briefRes.brief, ['[CollabHub Session Brief', 'Core Files (PageRank', 'Active Gotchas/Instincts:']);
  assert.equal(briefRes.brief.includes('·'), false, 'Session brief must contain zero middle-dot separators');

  const agyStart = runLifecycleHook(db, { event: 'session-start', client: 'antigravity', payload: { conversationId: 'conv-hook-1', workspacePaths: [tmp.proj], cwd: tmp.proj }, workspaceRoot: tmp.ws });
  assert.ok(Array.isArray(agyStart.injectSteps) && agyStart.injectSteps[0]?.systemMessage?.systemMessage?.includes('CollabHub Session Brief'));

  const claudeStart = runLifecycleHook(db, { event: 'session-start', client: 'claude', payload: { session_id: 'claude-hook-1', cwd: tmp.proj }, workspaceRoot: tmp.ws });
  assert.equal(claudeStart.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.ok(claudeStart.hookSpecificOutput?.additionalContext?.includes('CollabHub Session Brief'));

  assert.deepEqual(runLifecycleHook(db, { event: 'post-tool', client: 'antigravity', payload: { toolCall: { name: 'run_command' }, error: 'exit status 1', cwd: tmp.proj }, workspaceRoot: tmp.ws }), {});
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM improvement_items WHERE source = 'hook_tool_error'"), 1, 'PostToolUse hook failure must capture recurring friction into improvement_items');

  assert.deepEqual(runLifecycleHook(db, { event: 'stop', client: 'antigravity', payload: { cwd: tmp.proj }, workspaceRoot: tmp.ws }), { decision: 'allow' });
  assert.deepEqual(runLifecycleHook(db, { event: 'stop', client: 'claude', payload: { cwd: tmp.proj }, workspaceRoot: tmp.ws }), {});
  assert.deepEqual(runLifecycleHook(null, { event: 'session-start', client: 'antigravity', payload: 'malformed' }), { injectSteps: [{ systemMessage: { systemMessage: buildSessionBrief(null).brief } }] });

  // 3. planSetup / applySetup merges Claude hooks + Antigravity hooks.json cleanly with .bak backups
  const fakeHome = path.join(tmp.root, 'home');
  const claudeSettings = path.join(s.mkDir('home', '.claude'), 'settings.json');
  const agyPluginDir = s.mkDir('home', '.gemini', 'config', 'plugins', 'collab-hub-default');
  writeText(claudeSettings, JSON.stringify({
    enableWorkflows: true,
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep-me' }] }] },
  }, null, 2));

  const setupOpts = { projectDir: tmp.proj, clientSpecs: [], homedir: fakeHome, discoveryDeps: NOOP_DISCOVER_DEPS };
  const setupPlan = await planSetup(db, setupOpts);
  assert.equal(setupPlan.lifecycle_hooks.claude.will_write, true);
  assert.equal(setupPlan.lifecycle_hooks.antigravity.will_write, true);

  const setupApplied = await applySetup(db, { ...setupOpts, confirmed: true });
  assert.equal(setupApplied.lifecycle_hooks.claude.ok, true);
  assert.equal(setupApplied.lifecycle_hooks.antigravity.ok, true);
  assert.ok(fs.readdirSync(path.dirname(claudeSettings)).some((f) => f.startsWith('settings.json.bak.')));
  const writtenClaude = JSON.parse(readText(claudeSettings));
  assert.equal(writtenClaude.hooks.PreToolUse.length, 1, 'Existing unrelated Claude hooks must be preserved');
  assert.equal(writtenClaude.hooks.SessionStart.length, 1);
  assert.equal(writtenClaude.hooks.Stop.length, 1);
  const writtenAgyHooks = JSON.parse(readText(path.join(agyPluginDir, 'hooks.json')));
  for (const ev of ['SessionStart', 'PostToolUse', 'Stop']) assert.equal(writtenAgyHooks['collab-hub-session'][ev].length, 1);

  // 4. Live HTTP /api/session/brief (JSON + TOON) & POST /api/system/bootstrap
  const srv = await s.startServer(db, { autoPoller: false });
  const briefJsonRes = await srv.get(`/api/session/brief?project_dir=${encodeURIComponent(tmp.proj)}&client=antigravity`);
  assert.equal(briefJsonRes.status, 200);
  assert.ok(briefJsonRes.json.brief.includes('[CollabHub Session Brief'));

  const briefToonRes = await srv.get('/api/session/brief?format=toon');
  assert.equal(briefToonRes.status, 200);
  assert.equal(briefToonRes.headers.get('x-collabhub-format'), 'toon');

  const bootHttpRes = await srv.post('/api/system/bootstrap', { max_repos: 1, seed_project_memory: false });
  assert.equal(bootHttpRes.status, 200);
  assert.equal(bootHttpRes.json.recipes_total, 20);
}));

test('v3.2 Deliverable Quality & Anti-Slop Gate, DESIGN.md/SPEC.md Scaffolders, Worktree Overlay, Goldfish Brief & 20 Recipes', () => withTestScope('collabhub-quality-', async (s) => {
  const { root } = s.tmp;
  const sloppyWs = path.join(root, 'sloppy-ws');
  const sloppyProj = path.join(sloppyWs, 'sloppy-app');
  const cleanWs = path.join(root, 'clean-ws');
  const cleanProj = path.join(cleanWs, 'clean-app');
  const cleanWts = s.mkDir('clean-wts');
  for (const sub of [['sloppy-ws', 'sloppy-app', 'src'], ['clean-ws', 'clean-app', 'src'], ['clean-ws', 'clean-app', 'public'], ['clean-ws', 'clean-app', 'test']]) {
    s.mkDir(...sub);
  }
  const db = s.openDb(':memory:');

  // 1. Sloppy project -> verdict === 'reject', score < 60, exact rules caught, Goldfish brief generated
  writeText(path.join(sloppyProj, 'styles.css'), [
    '.hero { background: linear-gradient(135deg, #6366f1, #ec4899); }',
    '/* eyebrow pill spam */',
    '.a { @apply rounded-full eyebrow tracking-widest; }',
    '.b { @apply rounded-full eyebrow tracking-widest; }',
  ].join('\n'));
  writeText(path.join(sloppyProj, 'index.html'), [
    '<html><head><title>Slop</title></head>',
    '<body><!doctype html>',
    '<img src="hero.png" />',
    '<a href="#">Start</a>',
    '<button onclick="alert(\'Thanks!\')">Submit</button>',
    '<p>Coming soon feature banner</p>',
    '</body></html>',
  ].join('\n'));
  writeText(path.join(sloppyProj, 'src', 'app.js'), '// TODO: implement authentication handler\nexport function run(fn) {\n  try { fn(); } catch (err) {}\n}');
  writeText(path.join(sloppyProj, 'README.md'), 'Let us delve into this rich tapestry 🚀 ✨ 💡 🔥 🎯 🌟 🚀 ✨\n');

  const sloppyRes = auditDeliverableQuality(db, { projectDir: sloppyProj, workspaceRoot: sloppyWs });
  assert.equal(sloppyRes.verdict, 'reject');
  assert.ok(sloppyRes.score < 60, `Expected sloppy score < 60, got ${sloppyRes.score}`);
  const sloppyRules = new Set(sloppyRes.findings.map((f) => f.rule));
  for (const expectedRule of [
    'slop-purple-gradient', 'eyebrow-pill-spam', 'fake-dead-action', 'a11y-img-missing-alt',
    'a11y-missing-viewport-or-focus', 'not-implemented-stub', 'placeholder-copy',
    'empty-catch-block', 'ai-prose-cliche', 'emoji-hype-spam',
  ]) {
    assert.ok(sloppyRules.has(expectedRule), `Missing expected slop rule ${expectedRule}`);
  }
  assert.ok(sloppyRes.goldfish_review_brief.includes('[Goldfish Fresh-Context Review Brief'));
  assert.equal(sloppyRes.goldfish_review_brief.includes('·'), false);

  // 2. Scaffolders (all DESIGN_PRESETS dry-run, write, overwrite refusal & .bak backup, path jail)
  for (const preset of Object.keys(DESIGN_PRESETS)) {
    const dry = scaffoldDesignSystemMd({ preset, projectName: 'CleanApp', write: false });
    assert.equal(dry.written, false);
    assert.equal(dry.dry_run, true);
    assert.ok(dry.markdown.includes(`preset: "${preset}"`));
    assert.equal(dry.markdown.includes('·'), false);
  }
  const dryFile = scaffoldDesignSystemMd({ projectDir: cleanProj, preset: 'precision-obsidian', outputPath: 'DRY_DESIGN.md', write: false, workspaceRoot: cleanWs });
  assert.equal(dryFile.written, false);
  assert.equal(fs.existsSync(path.join(cleanProj, 'DRY_DESIGN.md')), false);

  const writtenDesign = scaffoldDesignSystemMd({ projectDir: cleanProj, projectName: 'CleanApp', preset: 'precision-obsidian', write: true, workspaceRoot: cleanWs });
  assert.equal(writtenDesign.written, true);
  assert.ok(fs.existsSync(path.join(cleanProj, 'DESIGN.md')));
  assert.throws(() => scaffoldDesignSystemMd({ projectDir: cleanProj, preset: 'swiss-grid', write: true, workspaceRoot: cleanWs }), /Refusing to overwrite/i);
  const overwrittenDesign = scaffoldDesignSystemMd({ projectDir: cleanProj, preset: 'swiss-grid', write: true, overwrite: true, workspaceRoot: cleanWs });
  assert.equal(overwrittenDesign.written, true);
  assert.ok(overwrittenDesign.backup_path && fs.existsSync(overwrittenDesign.backup_path));

  const writtenSpec = scaffoldVibeSpecMd({ projectDir: cleanProj, projectName: 'CleanApp', goal: 'Ship a reliable zero-slop telemetry UI.', write: true, workspaceRoot: cleanWs });
  assert.equal(writtenSpec.written, true);
  assert.ok(fs.existsSync(path.join(cleanProj, 'SPEC.md')));
  writeText(path.join(cleanProj, 'AGENTS.md'), '# CleanApp Rules\nRun tests before shipping.\n');

  assert.throws(() => auditDeliverableQuality(db, { projectDir: cleanProj, files: ['../escape.js'], workspaceRoot: cleanWs }), /escapes project root|Invalid relative/i);
  assert.throws(() => scaffoldDesignSystemMd({ projectDir: cleanProj, outputPath: '../escape.md', write: true, workspaceRoot: cleanWs }), /escapes project root|Invalid relative/i);

  // 3. High-craft clean project -> pass Grade A (>= 90), records quality_audit receipt
  writeText(path.join(cleanProj, 'package.json'), JSON.stringify({ name: 'clean-app', type: 'module' }, null, 2));
  writeText(path.join(cleanProj, 'src', 'styles.css'), [
    ':root { --surface-bg: #FFFFFF; --ink: #111315; --accent: #1D4ED8; }',
    'body { background: var(--surface-bg); color: var(--ink); font-family: system-ui, sans-serif; }',
    'button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }',
    '@media (max-width: 720px) { main { padding: 12px; } }',
  ].join('\n'));
  writeText(path.join(cleanProj, 'public', 'index.html'), [
    '<!doctype html>', '<html lang="en"><head>', '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '<title>Clean App</title>', '<link rel="stylesheet" href="../src/styles.css" />',
    '</head><body>', '<main><img src="arch.png" alt="Architecture diagram" /><button type="button" id="runBtn">Run</button></main>', '</body></html>',
  ].join('\n'));
  writeText(path.join(cleanProj, 'src', 'app.js'), 'export function runTask(cleanup) {\n  try { cleanup?.(); } catch { /* intentional best-effort cleanup */ }\n  return { ok: true };\n}');
  writeText(path.join(cleanProj, 'test', 'app.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('clean ok', () => { assert.ok(true); });\n");

  recordEvidenceReceipt(db, { project: 'clean-app', kind: 'test_run', actor: 'tester', summary: 'Clean tests passed', exitCode: 0 });
  const cleanAudit = auditDeliverableQuality(db, { projectDir: cleanProj, workspaceRoot: cleanWs, recordReceipt: true, actor: 'tester' });
  assert.equal(cleanAudit.verdict, 'pass');
  assert.equal(cleanAudit.grade, 'A');
  assert.ok(cleanAudit.score >= 90, `Expected clean score >= 90, got ${cleanAudit.score}`);
  assert.ok(cleanAudit.receipt_id && cleanAudit.receipt_id.startsWith('rcp_'));
  assert.equal(db.prepare('SELECT kind, verified FROM evidence_receipts WHERE receipt_id = ?').get(cleanAudit.receipt_id)?.kind, 'quality_audit');
  assert.equal(cleanAudit.warning, null);

  const emptyFilesAudit = auditDeliverableQuality(db, { projectDir: cleanProj, workspaceRoot: cleanWs, files: [] });
  assert.ok(typeof emptyFilesAudit.warning === 'string' && emptyFilesAudit.warning.includes('Empty file list'));
  assert.throws(() => auditDeliverableQuality(db, { projectDir: cleanProj, workspaceRoot: cleanWs, files: [123] }), /files.*non-empty|non-empty.*string|relative path/i);

  // 4. Worktree verifyWorktree attaches quality_gate overlay (including untracked files)
  initGitRepo(cleanProj, { email: 'qa@test.local', name: 'QA' });
  const wt = createWorktree(db, { repoDir: cleanProj, taskId: 'wt_qa_overlay', member: 'dsh', worktreeRoot: cleanWts, workspaceRoot: cleanWs });
  const ver = await verifyWorktree(db, { taskId: 'wt_qa_overlay', preset: 'node-test' });
  assert.equal(ver.passed, true);
  assert.ok(ver.quality_gate && typeof ver.quality_gate.score === 'number');
  assert.equal(ver.quality_gate.verdict, 'pass');

  fs.mkdirSync(path.join(wt.worktree_path, 'src'), { recursive: true });
  writeText(path.join(wt.worktree_path, 'src', 'slop-untracked.js'), `// ${'TO'}DO: unimplemented stub\nthrow new Error('not ' + 'implemented');\ntry { a(); } catch (err) {}\ntry { b(); } catch (err) {}\n`);
  const verUntracked = await verifyWorktree(db, { taskId: 'wt_qa_overlay', preset: 'node-test' });
  assert.equal(verUntracked.passed, true);
  assert.equal(verUntracked.quality_gate.verdict, 'reject');
  assert.ok(verUntracked.quality_gate.top_findings.some((f) => f.file === 'src/slop-untracked.js'));
  cleanupWorktree(db, { taskId: 'wt_qa_overlay', force: true, deleteBranch: true });

  // 5. buildSessionBrief includes PageRank coverage + full Contracts + Tip lines without mid-line truncation
  scanProjectAssets(db, { projectDir: cleanProj, workspaceRoot: cleanWs });
  const brief = buildSessionBrief(db, { projectDir: cleanProj, workspaceRoot: cleanWs, client: 'antigravity' });
  assert.ok(brief.chars <= 1100);
  assertIncludesAll(brief.brief, ['PageRank top of', 'explored', 'Contracts: SPEC=yes, DESIGN=yes, AGENTS=yes', 'Tip: call collab_plan(work_order=true)']);
  assert.equal(brief.brief.includes('·'), false);

  const recipes = listRecipes(db);
  assert.ok(recipes.length >= 20, `Expected >= 20 recipes, got ${recipes.length}`);
  for (const rid of ['impeccable-ui-craft', 'vibe-coding-openspec', 'humanizer-copy-polish', 'goldfish-fresh-review']) {
    assert.ok(recipes.some((r) => r.recipe_id === rid), `Missing built-in recipe ${rid}`);
  }

  // 6. MCP collab_evidence quality_audit + scaffold actions (profile count preserved at 57)
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.equal(getToolsForProfile('full').length, 57);
  const mcpAudit = await handleToolCall(db, 'collab_evidence', { action: 'quality_audit', project_dir: repoRoot });
  assert.ok(typeof mcpAudit.score === 'number' && ['pass', 'needs_rework', 'reject'].includes(mcpAudit.verdict));
  assert.equal((await handleToolCall(db, 'collab_evidence', { action: 'scaffold_design_md', preset: 'editorial-broadsheet', project: 'DemoUi', write: false })).written, false);
  assert.equal((await handleToolCall(db, 'collab_evidence', { action: 'scaffold_vibe_spec', goal: 'Zero-slop verification', project: 'DemoUi', write: false })).written, false);

  // 7. HTTP POST /api/quality/audit (JSON + TOON) & POST /api/quality/scaffold
  const srv = await s.startServer(db, { autoPoller: false });
  const httpQa = await srv.post('/api/quality/audit', { project_dir: repoRoot });
  assert.equal(httpQa.status, 200);
  assert.equal(httpQa.json.grade, 'A');
  assert.equal(httpQa.json.verdict, 'pass');

  const httpQaToon = await srv.post('/api/quality/audit?format=toon', { project_dir: repoRoot });
  assert.equal(httpQaToon.status, 200);
  assert.equal(httpQaToon.headers.get('x-collabhub-format'), 'toon');

  const httpScaf = await srv.post('/api/quality/scaffold', { kind: 'vibe_spec', goal: 'HTTP smoke test', write: false });
  assert.equal(httpScaf.status, 200);
  assert.equal(httpScaf.json.dry_run, true);
  assert.ok(httpScaf.json.markdown.includes('SPEC.md'));

  // 8. CLI quality, design-md & vibe-spec against temp DB & cleanWs
  const cliEnv = {
    ...process.env,
    COLLAB_HUB_APP_ROOT: path.join(root, 'cli-app'),
    COLLAB_HUB_DB_PATH: path.join(root, 'cli-qa.db'),
    COLLAB_HUB_POLICY_PATH: path.join(root, 'cli-policy.json'),
    COLLAB_HUB_WORKSPACE: cleanWs,
  };
  const runCli = (...args) => JSON.parse(execFileSync(process.execPath, ['bin/collab-hub.mjs', ...args], { cwd: process.cwd(), env: cliEnv, encoding: 'utf8' }));
  assert.equal(runCli('quality', '--dir', cleanProj).verdict, 'pass');
  assert.equal(runCli('design-md', '--preset', 'warm-craft', '--name', 'CliApp').dry_run, true);
  assert.equal(runCli('vibe-spec', '--goal', 'CLI spec check', '--name', 'CliApp').dry_run, true);
}));
