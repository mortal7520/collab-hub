/**
 * Shared test harness, lifecycle wrappers, HTTP/SSE clients, and DB/git fixtures
 * for the core CollabHub test suites.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { openHubDb, upsertMemberStatus } from '../src/db.mjs';
import { registerAgent } from '../src/registry.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const NOOP_DISCOVER_DEPS = {
  probeLocalEndpoint: async (entry) => ({ ...entry, reachable: false, models: [] }),
  locateBinary: async () => null,
};

export const realpath = (p) => (fs.realpathSync.native || fs.realpathSync)(p);
export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

export function fileIdentity(file) {
  const s = fs.statSync(file, { bigint: true });
  return [s.dev, s.ino, s.birthtimeNs].join(':');
}

export function withResource(acquire, release, fn) {
  const res = acquire();
  let isAsync = false;
  try {
    const out = fn(res);
    if (out && typeof out.then === 'function') {
      isAsync = true;
      return out.finally(() => release(res));
    }
    return out;
  } finally {
    if (!isAsync) release(res);
  }
}

export function makeTempDir(prefix = 'collabhub-test-', { real = false } = {}) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = real ? realpath(raw) : raw;
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }),
  };
}

export function withTempDir(prefixOrFn, maybeFn, opts) {
  const [prefix, fn] = typeof prefixOrFn === 'function' ? ['collabhub-test-', prefixOrFn] : [prefixOrFn, maybeFn];
  return withResource(() => makeTempDir(prefix, opts), (t) => t.cleanup(), (t) => fn(t.dir));
}

export function withHubDb(pathOrFn, maybeFn) {
  const [dbPath, fn] = typeof pathOrFn === 'function' ? [':memory:', pathOrFn] : [pathOrFn, maybeFn];
  return withResource(() => openHubDb(dbPath), (db) => db.close(), fn);
}

export function withTempDb(prefixOrFn, maybeFn) {
  const [prefix, fn] = typeof prefixOrFn === 'function' ? ['collabhub-db-', prefixOrFn] : [prefixOrFn, maybeFn];
  return withTempDir(prefix, (dir) => {
    const dbPath = path.join(dir, 'hub.db');
    return withHubDb(dbPath, (db) => fn({ dir, dbPath, db }));
  });
}

export function makeTempEnv(prefix = 'collab-hub-test-') {
  const dir = realpath(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const ws = path.join(dir, 'workspace');
  const proj = path.join(ws, 'demo-proj');
  const mem = path.join(dir, 'memory');
  const wts = path.join(dir, 'worktrees');
  const payloads = path.join(dir, 'payloads');
  for (const d of [proj, mem, wts, payloads]) fs.mkdirSync(d, { recursive: true });
  const dbPath = path.join(dir, 'hub.db');
  const db = openHubDb(dbPath);
  const wsDeps = { workspaceRoot: ws, extraRoots: [wts] };
  const deps = { ...wsDeps, memoryDir: mem };
  return {
    dir, ws, proj, mem, wts, payloads, dbPath, db, wsDeps, deps,
    cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); },
  };
}

export function withTempEnv(fn, prefix) {
  return withResource(() => makeTempEnv(prefix), (env) => env.cleanup(), fn);
}

export function withEnv(overrides, fn) {
  return withResource(
    () => {
      const prev = new Map();
      for (const [k, v] of Object.entries(overrides)) {
        prev.set(k, process.env[k]);
        if (v === undefined || v === null) delete process.env[k];
        else process.env[k] = String(v);
      }
      return prev;
    },
    (prev) => {
      for (const [k, v] of prev.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
    () => fn(),
  );
}

export function withPlatform(platform, fn) {
  return withResource(
    () => {
      const desc = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      return desc;
    },
    (desc) => { if (desc) Object.defineProperty(process, 'platform', desc); },
    () => fn(),
  );
}

export function withPatched(target, patches, fn) {
  return withResource(
    () => {
      const saved = new Map();
      for (const [k, v] of Object.entries(patches)) {
        saved.set(k, target[k]);
        target[k] = v;
      }
      return saved;
    },
    (saved) => { for (const [k, v] of saved.entries()) target[k] = v; },
    () => fn(),
  );
}

export function withSqlite(filePath, optsOrFn, maybeFn) {
  const [opts, fn] = typeof optsOrFn === 'function' ? [undefined, optsOrFn] : [optsOrFn, maybeFn];
  return withResource(() => (opts ? new DatabaseSync(filePath, opts) : new DatabaseSync(filePath)), (db) => db.close(), fn);
}

export function assertProps(actual, expected, label = '') {
  assert.ok(actual && typeof actual === 'object', label ? `${label}: expected object` : 'expected object');
  for (const [k, v] of Object.entries(expected)) {
    const msg = label ? `${label}: ${k}` : k;
    if (v instanceof RegExp) assert.match(String(actual[k] ?? ''), v, msg);
    else if (v !== null && typeof v === 'object') assert.deepEqual(actual[k], v, msg);
    else assert.equal(actual[k], v, msg);
  }
}

export function mkDir(base, ...parts) {
  const dir = path.join(base, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const readCol = (dbPath, sql, col) => withSqlite(dbPath, { readOnly: true }, (d) => d.prepare(sql).all().map((r) => r[col]));

export function writeFiles(root, fileMap) {
  for (const [rel, content] of Object.entries(fileMap)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (Buffer.isBuffer(content)) fs.writeFileSync(full, content);
    else fs.writeFileSync(full, content, 'utf8');
  }
}

export function gitExec(cwd, args, { ignore = true } = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ignore ? 'ignore' : ['ignore', 'pipe', 'pipe'] });
}

export function initGitRepo(dir, files = {}, { branch = 'main', message = 'init', email = 'test@local', name = 'Test', allowEmpty = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  writeFiles(dir, files);
  gitExec(dir, branch ? ['init', '-b', branch] : ['init', '--quiet']);
  gitExec(dir, ['config', 'user.email', email]);
  gitExec(dir, ['config', 'user.name', name]);
  if (Object.keys(files).length > 0) gitExec(dir, ['add', '-A']);
  gitExec(dir, ['commit', ...(allowEmpty ? ['--allow-empty'] : []), '-m', message]);
  return gitExec(dir, ['rev-parse', 'HEAD'], { ignore: false }).trim();
}

export function gitCommitFiles(dir, files, message = 'update') {
  writeFiles(dir, files);
  gitExec(dir, ['add', '-A']);
  gitExec(dir, ['commit', '-m', message]);
}

export function rawHttpRequest({ port, method = 'GET', pathName = '/', headers = {}, body = null, decompress = false }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let decoded = raw;
        const enc = decompress ? res.headers['content-encoding'] : null;
        if (enc === 'zstd' && typeof zlib.zstdDecompressSync === 'function') decoded = zlib.zstdDecompressSync(raw);
        else if (enc === 'br') decoded = zlib.brotliDecompressSync(raw);
        else if (enc === 'gzip') decoded = zlib.gunzipSync(raw);
        const text = decoded.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, rawBytes: raw.length, body: text, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined && body !== '') req.write(body);
    req.end();
  });
}

export async function withDashboard(db, optsOrFn, maybeFn) {
  const [opts, fn] = typeof optsOrFn === 'function' ? [{}, optsOrFn] : [optsOrFn || {}, maybeFn];
  const { createDashboardServer } = await import('../src/dashboard.mjs');
  const server = createDashboardServer(db, { host: '127.0.0.1', port: 0, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = `127.0.0.1:${port}`;
  const url = `http://${host}`;
  const csrfHeaders = { Host: host, 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' };
  const api = {
    server, port, host, url, csrfHeaders,
    req: (o) => rawHttpRequest({ port, ...o, headers: { Host: host, ...(o.headers || {}) } }),
    get: (pathName, headers = {}, decompress = true) => rawHttpRequest({ port, pathName, headers: { Host: host, ...headers }, decompress }),
    post: (pathName, body, headers = {}, decompress = true) => rawHttpRequest({
      port, method: 'POST', pathName, headers: { ...csrfHeaders, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body), decompress,
    }),
  };
  try {
    return await fn(api);
  } finally {
    try { await server.shutdown({ drainMs: 500 }); } catch {}
  }
}

export async function withCollabHub(optsOrFn, maybeFn) {
  const [opts, fn] = typeof optsOrFn === 'function' ? [{}, optsOrFn] : [optsOrFn || {}, maybeFn];
  const { createCollabHub } = await import('../src/index.mjs');
  return withTempDir(opts.prefix || 'ch-hub-', async (dir) => {
    const hub = await createCollabHub({ dbPath: path.join(dir, 'hub.db'), host: '127.0.0.1', port: 0, autoPoll: false, triggers: false, webhooks: false, ...opts });
    try {
      return await fn({ hub, db: hub.db, url: hub.url, dir });
    } finally {
      await hub.close();
    }
  });
}

export function readSseUntil(port, { path: urlPath = '/api/events/stream', headers = {}, onData, match, timeoutMs = 4000, keepOpen = false } = {}) {
  const pred = typeof match === 'function' ? match : (s) => s.includes(match);
  return new Promise((resolve, reject) => {
    let buf = '';
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        onData?.(buf, req, res);
        if (pred(buf)) {
          clearTimeout(timer);
          if (!keepOpen) req.destroy();
          resolve({ buf, req, res });
        }
      });
    });
    const timer = setTimeout(() => { req.destroy(); reject(new Error(`SSE timeout (${timeoutMs}ms): ${buf.slice(-300)}`)); }, timeoutMs);
    req.on('error', (e) => { if (e.code !== 'ECONNRESET') { clearTimeout(timer); reject(e); } });
    req.end();
  });
}

export function insertTask(db, {
  taskId, batchId = null, projectDir = '.', member = 'codex', role = 'implementer', channel = 'desktop-native',
  title = 't', prompt = 'p', state = 'running', externalId = null, resultText = null, evidenceJson = null,
  errorCode = null, errorMessage = null, ownerPid = null, worktreePath = null,
  createdAt = new Date().toISOString(), updatedAt = createdAt, completedAt = null,
}) {
  const ev = evidenceJson && typeof evidenceJson !== 'string' ? JSON.stringify(evidenceJson) : evidenceJson;
  db.prepare(`
    INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state,
      external_id, result_text, evidence_json, error_code, error_message, owner_pid, worktree_path, created_at, updated_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(taskId, batchId, projectDir, member, role, channel, title, prompt, state,
    externalId, resultText, ev, errorCode, errorMessage, ownerPid, worktreePath, createdAt, updatedAt, completedAt);
}

export function insertWorktree(db, {
  taskId, repoDir, worktreePath = repoDir, wslPath = worktreePath, branchName = `collab/dsh/${taskId}`,
  baseRef = 'main', member = 'dsh', state = 'active', now = new Date().toISOString(),
}) {
  db.prepare(`
    INSERT INTO worktrees (task_id, repo_dir, worktree_path, wsl_path, branch_name, base_ref, member, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(taskId, repoDir, worktreePath, wslPath, branchName, baseRef, member, state, now, now);
}

export function registerNodeCli(db, agentId, script, { name = agentId, roles = ['implementer'], passPrompt = false, promptMode, timeoutS = 20 } = {}) {
  const config = { command: process.execPath, args: ['-e', script, ...(passPrompt ? ['{{prompt}}'] : [])], timeout_s: timeoutS };
  if (promptMode) config.prompt_mode = promptMode;
  return registerAgent(db, { agentId, name, driver: 'generic-cli', roles, config });
}

export function seedRoster(db, entries = [
  ['codex', 'desktop-native', 'online', 'ready'],
  ['dsh', 'dsh-baton', 'online', 'ready'],
  ['claude', 'claude-cli', 'online', 'ready'],
  ['muse', 'muse-tailnet', 'idle', 'idle'],
  ['agy', 'desktop-native', 'offline', 'offline'],
]) {
  for (const [member, channel, state, detail] of entries) {
    upsertMemberStatus(db, { member, channel, state, sessions: [], detail });
  }
}

export const countEvents = (db, eventType) => Number(db.prepare('SELECT COUNT(*) AS c FROM events WHERE event_type = ?').get(eventType)?.c || 0);

export async function makeRoomFixture(db, rootDir, name, opts = {}) {
  const { createCollabRoom } = await import('../src/workspace-room.mjs');
  const ws = opts.workspaceRoot || path.join(rootDir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const room = await createCollabRoom(db, {
    name, goal: opts.goal ?? 'shared-room fixture', createGitRepo: false, writeAgentPointers: false,
    workspaceRoot: ws, confirmed: true, discoverDeps: NOOP_DISCOVER_DEPS, ...opts,
  });
  assert.equal(room.ok, true);
  assert.equal(room.dry_run, false);
  return { ws, room };
}
