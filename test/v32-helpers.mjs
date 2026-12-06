/**
 * Shared test harness and deduplicated fixtures for the modularized v3.2 test suites.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

import {
  claimApprovalForExecutionTx, createApprovalRequest, decideApprovalRequest, saveExecutionBrake,
} from '../src/approval-gates.mjs';
import { MEMORY_DIR } from '../src/config.mjs';
import { onDbTransactionSettled, openHubDb, upsertMemberStatus } from '../src/db.mjs';
import { hubBus } from '../src/event-bus.mjs';
import { dispatchBackgroundTask } from '../src/executors.mjs';
import { writeMemoryNote } from '../src/memory.mjs';
import { appendRoomLog, claimRoomPath, createCollabRoom } from '../src/workspace-room.mjs';
import { createWorktree, reviewWorktree } from '../src/worktree.mjs';

let _dashboardMod = null;
let _mcpServerMod = null;
async function getDashboardMod() {
  if (!_dashboardMod) _dashboardMod = await import('../src/dashboard.mjs');
  return _dashboardMod;
}
async function getMcpServerMod() {
  if (!_mcpServerMod) _mcpServerMod = await import('../src/mcp-server.mjs');
  return _mcpServerMod;
}

export const DB_MODULE_HREF = new URL('../src/db.mjs', import.meta.url).href;
export const ROOM_MODULE_HREF = new URL('../src/workspace-room.mjs', import.meta.url).href;
export const MEM_MODULE_HREF = new URL('../src/memory.mjs', import.meta.url).href;

export const NOOP_DISCOVER_DEPS = {
  probeLocalEndpoint: async (e) => ({ ...e, reachable: false, models: [] }),
  locateBinary: async () => null,
};

export const NOOP_MAIL_DEPS = {
  reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
};

export const CSRF_HEADERS = { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' };
export const GEN_HEADER_RE = /^<!-- room_log_gen:[a-f0-9]{16} -->$/;
export const GEN_INLINE_RE = /<!-- room_log_gen:[a-f0-9]{16} -->/;

export function realpath(p) {
  return (fs.realpathSync.native || fs.realpathSync)(p);
}

export function canonKey(p) {
  const norm = path.resolve(String(p));
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export const readText = (p) => fs.readFileSync(p, 'utf8');
export const writeText = (p, text) => fs.writeFileSync(p, text, 'utf8');
export const activeClaimCount = (text) => countOccurrences(text, '| active |');
export const stripClaimOrigins = (p) => writeText(p, readText(p).replace(/\s*<!--\s*claim_origin:[^>]+-->/g, ''));
export const dropLinesWith = (p, needle) => writeText(
  p,
  `${readText(p).replace(/\r?\n$/, '').split(/\r?\n/).filter((l) => !l.includes(needle)).join('\n').trimEnd()}\n`,
);

export function assertOccurrences(text, expected, defaultCount = 1) {
  if (typeof expected === 'string') {
    assert.equal(countOccurrences(text, expected), defaultCount);
  } else if (Array.isArray(expected)) {
    for (const needle of expected) assert.equal(countOccurrences(text, needle), defaultCount);
  } else {
    for (const [needle, count] of Object.entries(expected)) assert.equal(countOccurrences(text, needle), count);
  }
}

export function assertFileOccurrences(filePath, expected, defaultCount = 1) {
  assertOccurrences(readText(filePath), expected, defaultCount);
}

export function assertExists(dir, files, expected = true) {
  for (const f of files) assert.equal(fs.existsSync(path.join(dir, f)), expected, `${f} exists === ${expected}`);
}

export function assertIncludesAll(text, tokens) {
  for (const tok of tokens) assert.ok(text.includes(tok), `expected text to include ${tok}`);
}

export function assertOrderedTokens(text, tokens) {
  assertOccurrences(text, tokens);
  for (let i = 0; i < tokens.length - 1; i += 1) {
    assert.ok(text.indexOf(tokens[i]) < text.indexOf(tokens[i + 1]), `expected "${tokens[i]}" before "${tokens[i + 1]}"`);
  }
}

export function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

export async function waitForFile(flagPath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(flagPath) && Date.now() < deadline) await sleepMs(15);
  return fs.existsSync(flagPath);
}

export function claimsTable(title, rows) {
  return [
    `# Active File & Zone Claims — ${title}`,
    '',
    '| Path / Zone | Owner Agent | Lease Expires (ISO) | Status | Notes |',
    '|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

export function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function countOccurrences(text, needle) {
  return String(text).split(needle).length - 1;
}

export function makeTempWorkspace(prefix = 'collabhub-v32-') {
  const root = realpath(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const [ws, wts] = [path.join(root, 'ws'), path.join(root, 'wts')];
  const [proj, otherProj] = [path.join(ws, 'sample-service'), path.join(ws, 'forbidden-repo')];
  for (const d of [path.join(proj, 'src'), path.join(proj, 'test'), otherProj, wts]) fs.mkdirSync(d, { recursive: true });
  writeText(path.join(proj, 'package.json'), JSON.stringify({ name: 'sample-service', type: 'module' }, null, 2));
  writeText(path.join(proj, 'README.md'), '# Sample Service\n');
  writeText(path.join(proj, 'src', 'server.mjs'), "import { SQL } from './schema.mjs';\nexport function route(url) {\n  if (url.pathname === '/api/orders') return SQL.length;\n  if (url.pathname === '/api/users') return 200;\n  return 404;\n}");
  writeText(path.join(proj, 'src', 'schema.mjs'), 'export const SQL = `\n  CREATE TABLE IF NOT EXISTS orders_ledger (id TEXT PRIMARY KEY);\n`;');
  writeText(path.join(proj, 'test', 'server.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { route } from '../src/server.mjs';\ntest('route smoke', () => { assert.equal(route({ pathname: '/api/users' }), 200); });");
  return {
    root, dbPath: path.join(root, 'hub.db'), ws, wts, proj, otherProj,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

export function seedAgents(db) {
  upsertMemberStatus(db, { member: 'dsh', channel: 'dsh-baton', state: 'online', sessions: [], detail: 'ready' });
  upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', sessions: [], detail: 'ready' });
  upsertMemberStatus(db, { member: 'claude', channel: 'claude-cli', state: 'online', sessions: [], detail: 'ready' });
  upsertMemberStatus(db, { member: 'muse', channel: 'muse-tailnet', state: 'idle', sessions: [], detail: 'idle' });
}

export function gitExec(cwd, args, { ignore = true } = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ignore ? 'ignore' : ['ignore', 'pipe', 'pipe'],
  });
}

export function initGitRepo(cwd, { email = 'v32@test.local', name = 'V32 Test', message = 'init' } = {}) {
  gitExec(cwd, ['init', '-b', 'main']);
  gitExec(cwd, ['add', '-A']);
  gitExec(cwd, ['-c', `user.email=${email}`, '-c', `user.name=${name}`, 'commit', '-m', message]);
}

export function gitCommitFile(cwd, relPath, content, message = 'update', { email = 'v32@test.local', name = 'V32' } = {}) {
  const full = path.join(cwd, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  gitExec(cwd, ['add', relPath]);
  gitExec(cwd, ['-c', `user.email=${email}`, '-c', `user.name=${name}`, 'commit', '-m', message]);
}

export function makeDispatchDeps(tmp, overrides = {}) {
  return {
    workspaceRoot: tmp.ws,
    worktreeRoot: tmp.wts,
    extraRoots: [tmp.wts],
    ...NOOP_MAIL_DEPS,
    ...overrides,
  };
}

export const dshTask = (taskId, projectDir, prompt, extra = {}) => ({
  taskId, member: 'dsh', role: 'tester', projectDir, prompt, injectGuardrails: false, ...extra,
});

export const okMailDeps = (tmp, extra = {}) => ({
  workspaceRoot: tmp.ws,
  reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
  ...extra,
});

export async function getDeadPid() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
  await new Promise((r) => child.once('exit', r));
  return child.pid;
}

export function mockMailRpc(s, { slug, agentName = 'SilverWolf', getList, onCall } = {}) {
  const bodies = [];
  const restore = s.patch(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    bodies.push(body);
    if (onCall) {
      const custom = await onCall(body);
      if (custom !== undefined) return custom;
    }
    let result;
    if (body.params?.name === 'ensure_project') result = { structuredContent: { slug } };
    else if (body.params?.name === 'register_agent') result = { structuredContent: { name: agentName } };
    else if (body.method === 'resources/read') result = { contents: [{ text: JSON.stringify(getList ? getList() : []) }] };
    else result = { structuredContent: { released: 2 } };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200 });
  });
  return { bodies, restore };
}

export function saveGate(db, name, opts = {}) {
  return saveExecutionBrake(db, {
    name,
    kind: 'risk_gate',
    actionTypes: ['task_dispatch'],
    targetPattern: '*',
    effect: 'require_approval',
    ...opts,
  });
}

export function logRoom(db, roomId, message, { actor = 'codex', kind = 'note', ...rest } = {}) {
  return appendRoomLog(db, { roomId, actor, kind, message, ...rest });
}

export function claimPath(db, roomId, pathGlob, ownerAgent = 'codex', opts = {}) {
  return claimRoomPath(db, { roomId, ownerAgent, pathGlob, ...opts });
}

export function approvalStatus(db, id) {
  return db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(id)?.status;
}

export function taskState(db, id) {
  return db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(id)?.state;
}

export function wtRow(db, id) {
  return db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(id);
}

export function activeClaimCountDb(db) {
  return countRows(db, "SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'");
}

export function cleanupCount(db, taskId) {
  return taskId
    ? countRows(db, 'SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = ?', taskId)
    : countRows(db, 'SELECT COUNT(*) AS n FROM pre_send_lease_cleanups');
}

export function logSynced(db, msg) {
  return db.prepare('SELECT file_synced FROM room_log WHERE message = ?').get(msg)?.file_synced;
}

export function claimApprovalToken(db, {
  actionType, summary, payloadSha256, member = 'dsh', projectDir, payloadPreview, decidedBy = 'ops',
}) {
  const apr = createApprovalRequest(db, { actionType, summary, payloadSha256, member, projectDir, payloadPreview });
  decideApprovalRequest(db, { approvalId: apr.approval_id, decision: 'approve', decidedBy });
  claimApprovalForExecutionTx(db, {
    approvalId: apr.approval_id, expectedActionType: actionType, expectedPayloadSha256: payloadSha256,
  });
  return apr;
}

export async function approveGatedDispatch(db, input, deps) {
  const { approvalId } = await expectApprovalRequired(() => dispatchBackgroundTask(db, input, deps));
  decideApprovalRequest(db, { approvalId, decision: 'approve', decidedBy: 'ops' });
  return approvalId;
}

export function setupReviewedWorktree(db, tmp, {
  taskId, file, content, commitMsg, repoDir = tmp.proj, gitAuthor = { email: 'bot@local.test', name: 'CollabBot' },
}) {
  const wt = createWorktree(db, { repoDir, taskId, member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
  gitCommitFile(wt.worktree_path, file, content, commitMsg, gitAuthor);
  reviewWorktree(db, { taskId });
  const row = wtRow(db, taskId);
  return { wt, row, sha: row.reviewed_head_sha };
}

export async function createRoom(db, opts) {
  return createCollabRoom(db, {
    goal: '',
    confirmed: true,
    createGitRepo: false,
    writeAgentPointers: false,
    discoverDeps: NOOP_DISCOVER_DEPS,
    ...opts,
  });
}

export function insertRawRoom(db, {
  roomId, name, roomDir, goal = '', agentsJson = '["codex","claude"]', reconcileNeeded = 0, now = new Date().toISOString(),
}) {
  db.prepare(`
    INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, room_log_reconcile_needed, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(roomId, name, roomDir, goal, agentsJson, reconcileNeeded, now, now);
}

export function insertRawTask(db, {
  taskId, projectDir, member = 'dsh', role = 'implementer', channel = 'dsh-baton', title = 'Task',
  prompt = 'Prompt', state = 'running', batchId = null, payloadSha256 = null, errorCode = null,
  errorMessage = null, resultText = null, evidenceJson = null, ownerPid = null, now = new Date().toISOString(),
}) {
  db.prepare(`
    INSERT INTO tasks (
      task_id, batch_id, project_dir, member, role, channel, title, prompt, state,
      payload_sha256, error_code, error_message, result_text, evidence_json, owner_pid, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    taskId, batchId, projectDir, member, role, channel, title, prompt, state,
    payloadSha256, errorCode, errorMessage, resultText, evidenceJson, ownerPid, now, now,
  );
}

export function seedRoomLogs(db, roomId, count, {
  actor = 'codex', kind = 'note', prefix = 'seed', padLen = 0, padChar = 'x', tx = false,
} = {}) {
  const pad = padLen > 0 ? `_${padChar.repeat(padLen)}` : '';
  if (tx) db.exec('BEGIN IMMEDIATE;');
  try {
    const rows = [];
    for (let i = 0; i < count; i += 1) rows.push(appendRoomLog(db, { roomId, actor, kind, message: `${prefix}_${i}${pad}` }));
    if (tx) db.exec('COMMIT;');
    return rows;
  } catch (err) {
    if (tx) { try { db.exec('ROLLBACK;'); } catch {} }
    throw err;
  }
}

export function countRows(db, sql, ...params) {
  return Number(db.prepare(sql).get(...params)?.n ?? 0);
}

export function countMeta(db, key, { like = false } = {}) {
  const sql = like
    ? 'SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE ?'
    : 'SELECT COUNT(*) AS n FROM hub_meta WHERE key = ?';
  return countRows(db, sql, key);
}

export function countEvents(db, eventType, { roomId } = {}) {
  if (roomId) {
    return countRows(
      db,
      "SELECT COUNT(*) AS n FROM events WHERE event_type = ? AND json_extract(payload_json, '$.room_id') = ?",
      eventType,
      roomId,
    );
  }
  return countRows(db, 'SELECT COUNT(*) AS n FROM events WHERE event_type = ?', eventType);
}

export function countUnsyncedLogs(db, roomId) {
  return countRows(db, 'SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1', roomId);
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM hub_meta WHERE key = ?').get(key)?.value;
}

export function setMeta(db, key, value, now = new Date().toISOString()) {
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(key, str, now);
}

export function delMeta(db, key) {
  db.prepare('DELETE FROM hub_meta WHERE key = ?').run(key);
}

export function getRoomRow(db, roomId) {
  return db.prepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(roomId);
}

export function latestEventPayload(db, eventType, roomId) {
  const row = db.prepare(`
    SELECT payload_json FROM events
    WHERE event_type = ? AND json_extract(payload_json, '$.room_id') = ?
    ORDER BY id DESC LIMIT 1
  `).get(eventType, roomId);
  return row?.payload_json ? JSON.parse(row.payload_json) : null;
}

export async function withTempTrigger(db, name, ddlAfterName, fn) {
  db.exec(`CREATE TEMP TRIGGER ${name} ${ddlAfterName}`);
  try {
    return await fn();
  } finally {
    db.exec(`DROP TRIGGER IF EXISTS temp.${name}; DROP TRIGGER IF EXISTS ${name};`);
  }
}

export async function openRoom(s, dbName, roomName, projName, opts = {}) {
  const proj = s.mkProj(projName);
  const dbPath = s.dbPath(dbName);
  const db = s.openDb(dbPath);
  const room = await createRoom(db, { name: roomName, projectDir: proj, workspaceRoot: s.tmp.ws, ...opts });
  const dir = realpath(proj);
  return {
    proj, dir, dbPath, db, room, roomId: room.room_id,
    logPath: path.join(dir, 'ROOM-LOG.md'),
    claimsPath: path.join(dir, 'CLAIMS.md'),
    lockDbPath: path.join(dir, '.ROOM-LOG.md.lock.db'),
    legacyLock: path.join(dir, '.ROOM-LOG.md.lock'),
  };
}

export async function openSharedPair(s, prefix, roomName, projName) {
  const proj = s.mkProj(projName);
  const dbAPath = s.dbPath(`${prefix}-a.sqlite`);
  const dbBPath = s.dbPath(`${prefix}-b.sqlite`);
  const dbA = s.openDb(dbAPath);
  const dbB = s.openDb(dbBPath);
  const rA = await createRoom(dbA, { name: roomName, projectDir: proj, workspaceRoot: s.tmp.ws });
  const rB = await createRoom(dbB, { name: roomName, projectDir: proj, workspaceRoot: s.tmp.ws });
  const dir = realpath(proj);
  return {
    proj, dir, dbAPath, dbBPath, dbA, dbB, rA, rB,
    logPath: path.join(dir, 'ROOM-LOG.md'),
    claimsPath: path.join(dir, 'CLAIMS.md'),
  };
}

export async function createTrackedRoom(s, db, opts) {
  s.trackMem(opts.name);
  return createRoom(db, { workspaceRoot: s.tmp.ws, ...opts });
}

export function startDash(s, db, extraOpts = {}) {
  return s.startServer(db, { dispatchDeps: { workspaceRoot: s.tmp.ws, extraRoots: [s.tmp.wts] }, ...extraOpts });
}

export function countRenamesOn(s, targetPath, fn) {
  const target = path.resolve(targetPath);
  const orig = fs.renameSync;
  let count = 0;
  const restore = s.patch(fs, 'renameSync', (from, to) => {
    if (path.resolve(String(to)) === target) count += 1;
    return orig.call(fs, from, to);
  });
  try { fn(); } finally { restore(); }
  return count;
}

export function measureFileReads(s, targetPath, fn) {
  const target = path.resolve(targetPath);
  let readBytes = 0;
  let readFileCalls = 0;
  let renames = 0;
  const openMap = new Set();
  const [origOpen, origClose, origRead, origReadFile, origRename] = [
    fs.openSync, fs.closeSync, fs.readSync, fs.readFileSync, fs.renameSync,
  ];
  const rO = s.patch(fs, 'openSync', function trackOpen(p, flags, mode) {
    const fd = origOpen.call(this, p, flags, mode);
    if (path.resolve(String(p)) === target) openMap.add(fd);
    return fd;
  });
  const rC = s.patch(fs, 'closeSync', function trackClose(fd) { openMap.delete(fd); return origClose.call(this, fd); });
  const rRd = s.patch(fs, 'readSync', function countRead(fd, buf, off, len, pos) {
    const n = origRead.call(this, fd, buf, off, len, pos);
    if (openMap.has(fd) && n > 0) readBytes += Number(n || 0);
    return n;
  });
  const rRf = s.patch(fs, 'readFileSync', function countReadFile(p, opt) {
    if (path.resolve(String(p)) === target) readFileCalls += 1;
    return origReadFile.call(this, p, opt);
  });
  const rRn = s.patch(fs, 'renameSync', function countRename(from, to) {
    if (path.resolve(String(to)) === target) renames += 1;
    return origRename.call(this, from, to);
  });
  try { fn(); } finally { rRn(); rRf(); rRd(); rC(); rO(); }
  return { readBytes, readFileCalls, renames };
}

export function collectUnrelatedRealpathHits(s, unrelatedDirs, fn) {
  const hits = [];
  const restore = s.patchRealpath((p) => {
    if (unrelatedDirs.has(canonKey(p))) hits.push(path.resolve(String(p)));
  });
  try { fn(); } finally { restore(); }
  return hits;
}

export function runWithUnrelatedWriteLock(db, dbLock, eventType, fn) {
  let acquired = false;
  let unsub = null;
  unsub = onDbTransactionSettled(db, () => {
    if (unsub) { try { unsub(); } catch {} unsub = null; }
    dbLock.exec('BEGIN IMMEDIATE;');
    dbLock.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)').run(
      eventType, 'codex', '{}', new Date().toISOString(),
    );
    acquired = true;
  });
  db.exec('BEGIN IMMEDIATE;');
  try {
    fn();
    db.exec('COMMIT;');
  } catch (err) {
    if (db.isTransaction) { try { db.exec('ROLLBACK;'); } catch {} }
    throw err;
  }
  return acquired;
}

export function writeLockedNote(s, dbPath, db, lockEventType, noteArgs) {
  const dbLock = s.openDb(dbPath);
  db.exec('PRAGMA busy_timeout = 40;');
  runWithUnrelatedWriteLock(db, dbLock, lockEventType, () => writeMemoryNote(db, noteArgs));
  dbLock.exec('COMMIT;');
  s.closeDb(dbLock);
  db.exec('PRAGMA busy_timeout = 8000;');
}

export function seedFailingPendingExports(s, dbPath, db, {
  prefix, failCount, total = 160, badMemDir, goodMemDir, lockEventType, healthyTitle, healthyContent, slugPrefix = 'n',
}) {
  const candidates = Array.from({ length: total }, (_, i) => {
    const proj = `${prefix}-${i}`;
    const slug = `${slugPrefix}-${i}`;
    return { proj, slug, h: createHash('sha256').update(`${proj}\0${slug}`).digest('hex').slice(0, 24) };
  }).sort((a, b) => a.h.localeCompare(b.h));
  const badItems = candidates.slice(0, failCount);
  const healthyItem = candidates[candidates.length - 1];
  db.exec('BEGIN IMMEDIATE;');
  for (const item of badItems) {
    writeMemoryNote(db, {
      project: item.proj, slug: item.slug, title: `Fail ${item.slug}`,
      content: `failing content ${item.slug}`, memoryDir: badMemDir,
    });
  }
  db.exec('COMMIT;');
  writeLockedNote(s, dbPath, db, lockEventType, {
    project: healthyItem.proj, slug: healthyItem.slug,
    title: healthyTitle, content: healthyContent, memoryDir: goodMemDir,
  });
  return {
    badItems,
    healthyItem,
    healthyPath: path.join(goodMemDir, healthyItem.proj, `${healthyItem.slug}.md`),
  };
}

export async function seedClaimRooms(s, db, { count, namePrefix, projPrefix = namePrefix, pathPrefix, goalPrefix = '', pad2 = false, markDirty = false }) {
  const roomIds = [];
  const dirSet = new Set();
  for (let i = 0; i < count; i += 1) {
    const tag = pad2 ? String(i).padStart(2, '0') : String(i);
    const dir = s.mkProj(`${projPrefix}-${tag}`);
    const r = await createTrackedRoom(s, db, {
      name: `${namePrefix}-${tag}`, projectDir: dir, ...(goalPrefix ? { goal: `${goalPrefix} ${i}` } : {}),
    });
    claimPath(db, r.room_id, `src/${pathPrefix}-${i}.mjs`);
    roomIds.push(r.room_id);
    dirSet.add(canonKey(realpath(dir)));
  }
  const placeholders = roomIds.map(() => '?').join(', ');
  if (markDirty && roomIds.length > 0) {
    db.prepare(`UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id IN (${placeholders})`).run(...roomIds);
  }
  return { roomIds, dirSet, placeholders };
}

export function countRoomScans(s, db, fn) {
  let fullRoomScans = 0;
  let canonRangeScans = 0;
  const origPrep = db.__origPrepare;
  const restore = s.patch(db, '__origPrepare', function spyRoomScans(sql) {
    if (typeof sql === 'string') {
      if (sql.includes('SELECT room_id, room_dir FROM collab_rooms') && !sql.includes('WHERE')) fullRoomScans += 1;
      if (sql.includes("key >= 'room_canon_dir:' AND key < 'room_canon_dir;'")) canonRangeScans += 1;
    }
    return origPrep.call(this, sql);
  });
  try { fn(); } finally { restore(); }
  return { fullRoomScans, canonRangeScans };
}

export async function withFsErrorOnce(s, method, matchFn, errObj, fn) {
  const orig = fs[method];
  let triggered = false;
  const restore = s.patch(fs, method, (...args) => {
    if (!triggered && matchFn(...args)) {
      triggered = true;
      throw errObj;
    }
    return orig.apply(fs, args);
  });
  try {
    await fn();
  } finally {
    restore();
  }
  return triggered;
}

export function runWorkerUntilExit(s, code, workerData) {
  return new Promise((resolve, reject) => {
    const w = new Worker(code, { eval: true, workerData });
    s.trackWorker(w);
    w.once('error', (err) => { s.untrackWorker(w); if (!w.__cleanupTerminating) reject(err); else resolve(); });
    w.once('exit', (c) => {
      s.untrackWorker(w);
      if (c === 0 || w.__cleanupTerminating) resolve();
      else reject(new Error(`Worker exited with ${c}`));
    });
  });
}

export function execRemoteDb(dbPath, memDir, code) {
  execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, COLLAB_HUB_DB_PATH: dbPath, COLLAB_HUB_MEMORY_DIR: memDir },
  });
}

export async function httpJson(baseUrl, urlPath, { method = 'GET', body, headers = {}, csrf = false } = {}) {
  const hdrs = { ...(csrf ? CSRF_HEADERS : {}), ...headers };
  const opts = { method, headers: hdrs };
  if (body !== undefined) {
    opts.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (!hdrs['Content-Type'] && !hdrs['content-type']) hdrs['Content-Type'] = 'application/json';
  }
  const resp = await fetch(`${baseUrl}${urlPath}`, opts);
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: resp.status, headers: resp.headers, text, json };
}

export function rawHttp(port, urlPath, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: { Host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const text = raw.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, raw, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    req.end();
  });
}

export function parseSseFrames(raw) {
  return [...String(raw).matchAll(/id: ([^\r\n]+)\r?\ndata: ([^\r\n]+)/g)]
    .map((m) => ({ sseId: m[1], data: JSON.parse(m[2]) }));
}

export function openSseStream(port, { path: urlPath = '/api/events/stream', lastEventId, headers = {} } = {}) {
  let buf = '';
  const waiters = [];
  const reqHeaders = { Host: `127.0.0.1:${port}`, ...headers };
  if (lastEventId !== undefined && lastEventId !== null) reqHeaders['Last-Event-ID'] = String(lastEventId);

  let settledErr = null;
  const checkWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.pred(buf)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(buf);
      }
    }
  };

  const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers: reqHeaders }, (res) => {
    res.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      checkWaiters();
    });
  });
  req.on('error', (err) => {
    if (err.code === 'ECONNRESET') return;
    settledErr = err;
    for (const w of waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  });
  req.end();

  const waitFor = (needleOrPred, timeoutMs = 8000) => {
    const pred = typeof needleOrPred === 'function' ? needleOrPred : (s) => s.includes(needleOrPred);
    if (pred(buf)) return Promise.resolve(buf);
    if (settledErr) return Promise.reject(settledErr);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((x) => x.resolve === resolve);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`SSE waitFor timeout (${timeoutMs}ms); buffer tail: ${buf.slice(-300)}`));
      }, timeoutMs);
      waiters.push({ pred, resolve, reject, timer });
    });
  };

  return {
    req,
    waitFor,
    waitConnected: (timeoutMs = 8000) => waitFor('"type":"connected"', timeoutMs),
    buffer: () => buf,
    frames: () => parseSseFrames(buf),
    close: () => { try { req.destroy(); } catch {} },
  };
}

export async function collectSseUntil(port, stopNeedle, opts = {}) {
  const stream = openSseStream(port, opts);
  try {
    const raw = await stream.waitFor(stopNeedle, opts.timeoutMs ?? 8000);
    return { raw, frames: parseSseFrames(raw) };
  } finally {
    stream.close();
  }
}

export function waitExit(child) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

export function runNodeModule(code, { env, cwd = process.cwd() } = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd, encoding: 'utf8', windowsHide: true, ...(env ? { env } : {}) });
}

export function spawnNodeModule(code, { scope, env, cwd = process.cwd() } = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(env ? { env } : {}) });
  scope?.trackChild(child);
  const wait = waitExit(child).finally(() => scope?.untrackChild(child));
  return { child, wait };
}

export async function spawnLockHolder(lockDbPath, { scope, mode = 'EXCLUSIVE' } = {}) {
  const code = `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(${JSON.stringify(lockDbPath)}); db.exec('BEGIN ${mode};'); console.log('LOCKED'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  scope?.trackChild(child);
  await new Promise((resolve, reject) => {
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += String(d); if (out.includes('LOCKED')) resolve(); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.once('exit', (c) => reject(new Error(`lockHolder exited early (${c}): ${err}`)));
  });
  return {
    child,
    killAndWait: async () => {
      if (child.exitCode === null) {
        const p = new Promise((r) => child.once('exit', r));
        child.kill();
        await p;
      }
      scope?.untrackChild(child);
    },
  };
}

export function spawnRoomAppender({ dbPath, roomId, actor = 'codex', kind = 'note', message, sync = false, scope, env }) {
  const code = `
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { appendRoomLog } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const db = openHubDb(${JSON.stringify(dbPath)});
    try { appendRoomLog(db, { roomId: ${JSON.stringify(roomId)}, actor: ${JSON.stringify(actor)}, kind: ${JSON.stringify(kind)}, message: ${JSON.stringify(message)} }); }
    finally { db.close(); }
  `;
  return sync ? runNodeModule(code, { env }) : spawnNodeModule(code, { scope, env });
}

export function spawnCrashOnRoomAppend({ dbPath, roomId, logPath, marker, exitCode = 2, actor = 'codex', hookRename = false, sync = false, scope, env }) {
  const renameHook = hookRename ? `
    const origRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      const res = origRename.call(fs, from, to);
      if (path.resolve(String(to)) === targetLog && fs.readFileSync(targetLog, 'utf8').includes(${JSON.stringify(marker)})) process.exit(${exitCode});
      return res;
    };` : '';
  const code = `
    import fs from 'node:fs'; import path from 'node:path';
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { appendRoomLog } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const targetLog = path.resolve(${JSON.stringify(logPath)});
    const origAppend = fs.appendFileSync;
    fs.appendFileSync = (p, data, opts) => {
      const res = origAppend.call(fs, p, data, opts);
      if (path.resolve(String(p)) === targetLog && String(data).includes(${JSON.stringify(marker)})) process.exit(${exitCode});
      return res;
    };${renameHook}
    appendRoomLog(openHubDb(${JSON.stringify(dbPath)}), { roomId: ${JSON.stringify(roomId)}, actor: ${JSON.stringify(actor)}, kind: 'note', message: ${JSON.stringify(marker)} });
  `;
  return sync ? runNodeModule(code, { env }) : spawnNodeModule(code, { scope, env });
}

export function runWorkerModule(code, workerData, { scope } = {}) {
  let done = false;
  const worker = new Worker(code, { eval: true, workerData });
  scope?.trackWorker(worker);
  const promise = new Promise((resolve, reject) => {
    worker.on('message', (msg) => { done = true; resolve(msg); });
    worker.on('error', reject);
  });
  return { worker, promise, isDone: () => done, terminate: async () => { await worker.terminate(); scope?.untrackWorker(worker); } };
}

export async function callMcpRpc(db, method, params, { id = 'rpc_1', ...opts } = {}) {
  const { handleMcpJsonRpcMessage } = await getMcpServerMod();
  return handleMcpJsonRpcMessage(db, { jsonrpc: '2.0', id, method, params }, opts);
}

export const callMcpTool = (db, name, args, opts = {}) => callMcpRpc(db, 'tools/call', { name, arguments: args }, opts);

export async function expectApprovalRequired(fn, { expectCanResume } = {}) {
  let caught = null;
  try { await fn(); } catch (err) { caught = err; }
  assert.ok(caught, 'expected APPROVAL_REQUIRED error');
  assert.equal(caught.code, 'APPROVAL_REQUIRED');
  if (expectCanResume !== undefined) assert.equal(caught.approval?.can_resume, expectCanResume);
  assert.ok(caught.approval?.approval_id, 'expected approval_id on error');
  return { approvalId: caught.approval.approval_id, err: caught };
}

export function createTestScope(prefix = 'collabhub-v32-', { memProjects = [] } = {}) {
  const tmp = makeTempWorkspace(prefix);
  const [dbs, rawDbs, fds, servers, busListeners, children, workers] = Array.from({ length: 7 }, () => new Set());
  const patches = [];
  const envRestores = new Map();
  const memProjectSet = new Set(memProjects);
  const mk = (base, segs) => { const d = path.join(base, ...segs); fs.mkdirSync(d, { recursive: true }); return d; };

  const scope = {
    tmp,
    dbPath: (name) => path.join(tmp.root, name),
    mkDir: (...segs) => mk(tmp.root, segs),
    mkProj: (name) => mk(tmp.ws, [name]),
    openDb: (p = ':memory:') => { const db = openHubDb(p); dbs.add(db); return db; },
    closeDb: (db) => { if (!db) return; dbs.delete(db); try { db.close(); } catch {} },
    openRawDb: (p) => { const db = new DatabaseSync(p); rawDbs.add(db); return db; },
    closeRawDb: (db) => {
      if (!db) return;
      rawDbs.delete(db);
      try { if (db.isTransaction) db.exec('ROLLBACK;'); } catch {}
      try { db.close(); } catch {}
    },
    openFd: (p, flags = 'r') => { const fd = fs.openSync(p, flags); fds.add(fd); return fd; },
    closeFd: (fd) => { if (fd == null) return; fds.delete(fd); try { fs.closeSync(fd); } catch {} },
    patch: (target, prop, replacement) => {
      const orig = target[prop];
      target[prop] = replacement;
      let restored = false;
      const restore = () => { if (!restored) { restored = true; target[prop] = orig; } };
      patches.push(restore);
      return restore;
    },
    patchRealpath: (onPath) => {
      const origRp = fs.realpathSync;
      const origNative = fs.realpathSync.native;
      const wrapped = function trackedRealpath(p, opt) { onPath(p); return origRp.call(fs, p, opt); };
      wrapped.native = function trackedRealpathNative(p, opt) { onPath(p); return origNative.call(fs.realpathSync, p, opt); };
      fs.realpathSync = wrapped;
      let restored = false;
      const restore = () => { if (!restored) { restored = true; fs.realpathSync = origRp; fs.realpathSync.native = origNative; } };
      patches.push(restore);
      return restore;
    },
    patchEnv: (key, val) => {
      if (!envRestores.has(key)) envRestores.set(key, process.env[key]);
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    },
    onBus: (fn) => { busListeners.add(fn); hubBus.on('hub-event', fn); return () => scope.offBus(fn); },
    offBus: (fn) => { busListeners.delete(fn); try { hubBus.off('hub-event', fn); } catch {} },
    trackChild: (c) => { children.add(c); return c; },
    untrackChild: (c) => { children.delete(c); },
    trackWorker: (w) => { workers.add(w); return w; },
    untrackWorker: (w) => { workers.delete(w); },
    trackMem: (...projs) => { for (const p of projs) memProjectSet.add(p); },
    startServer: async (db, opts = {}) => {
      const { createDashboardServer } = await getDashboardMod();
      const server = createDashboardServer(db, { host: '127.0.0.1', port: 0, ...opts });
      servers.add(server);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const close = async (drainMs = 10) => { servers.delete(server); try { await server.shutdown({ drainMs }); } catch {} };
      return {
        server, port, baseUrl, close,
        get: (u, o = {}) => httpJson(baseUrl, u, { method: 'GET', ...o }),
        post: (u, body, o = {}) => httpJson(baseUrl, u, { method: 'POST', csrf: true, body, ...o }),
        raw: (u, o = {}) => rawHttp(port, u, o),
        sse: (o = {}) => openSseStream(port, o),
        collectSse: (stop, o = {}) => collectSseUntil(port, stop, o),
      };
    },
    cleanup: async () => {
      for (let i = patches.length - 1; i >= 0; i -= 1) { try { patches[i](); } catch {} }
      patches.length = 0;
      for (const [k, v] of envRestores) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      envRestores.clear();
      for (const fn of [...busListeners]) { try { hubBus.off('hub-event', fn); } catch {} }
      busListeners.clear();
      for (const s of [...servers]) { try { await s.shutdown({ drainMs: 10 }); } catch {} }
      servers.clear();
      for (const fd of [...fds]) { try { fs.closeSync(fd); } catch {} }
      fds.clear();
      for (const db of [...rawDbs]) { try { if (db.isTransaction) db.exec('ROLLBACK;'); } catch {} try { db.close(); } catch {} }
      rawDbs.clear();
      for (const db of [...dbs]) { try { db.close(); } catch {} }
      dbs.clear();
      for (const c of [...children]) { try { if (c.exitCode === null) c.kill(); } catch {} }
      children.clear();
      for (const w of [...workers]) { w.__cleanupTerminating = true; try { await w.terminate(); } catch {} }
      workers.clear();
      for (const proj of memProjectSet) {
        try { fs.rmSync(path.join(MEMORY_DIR, proj), { recursive: true, force: true, maxRetries: 3 }); } catch {}
      }
      tmp.cleanup();
    },
  };
  return scope;
}

export async function withTestScope(prefix, optsOrFn, maybeFn) {
  const hasOpts = typeof optsOrFn === 'object' && optsOrFn !== null;
  const fn = hasOpts ? maybeFn : optsOrFn;
  const scope = createTestScope(prefix, hasOpts ? optsOrFn : {});
  try {
    return await fn(scope);
  } finally {
    await scope.cleanup();
  }
}
