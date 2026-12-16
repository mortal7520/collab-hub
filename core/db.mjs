import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { boundedJson, makeError, nowIso, safeJsonParse, sha256Hex } from './config.mjs';

// Read projection only. A legacy DSH completion must prove the same run and generation.
export const REMOTE_ACTIVE_SQL = `CASE WHEN tasks.remote_active = 1
  AND tasks.status = 'completed' AND tasks.member = 'dsh' AND length(tasks.external_id) > 0
  AND NOT EXISTS (SELECT 1 FROM steps WHERE task_id = tasks.id AND status IN ('running','dispatched'))
  AND EXISTS (SELECT 1 FROM steps s WHERE s.rowid = (
      SELECT max(rowid) FROM steps WHERE task_id = tasks.id AND kind = 'engine_turn')
    AND s.exec_gen = tasks.exec_gen AND s.status = 'completed'
    AND CASE WHEN json_valid(s.output_json) THEN
      json_type(s.output_json,'$.pending_remote') = 'false'
      AND json_type(s.output_json,'$.reattached') = 'true'
      AND json_extract(s.output_json,'$.external_id') = tasks.external_id END)
  THEN 0 ELSE tasks.remote_active END`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  member TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'implementer',
  project_dir TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'created',
  parent_id TEXT,
  batch_id TEXT,
  worktree_path TEXT,
  branch_name TEXT,
  base_ref TEXT,
  file_set_json TEXT NOT NULL DEFAULT '[]',
  external_id TEXT,
  remote_active INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  boot_id TEXT,
  owner_pid INTEGER,
  owner_pid_start_time TEXT,
  exec_gen INTEGER NOT NULL DEFAULT 0,
  ci_round INTEGER NOT NULL DEFAULT 0,
  max_ci_rounds INTEGER NOT NULL DEFAULT 2,
  pid INTEGER,
  pid_start_time TEXT,
  result_text TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_batch ON tasks(batch_id);

CREATE TABLE IF NOT EXISTS steps (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  input_hash TEXT NOT NULL DEFAULT '',
  output_json TEXT NOT NULL DEFAULT '{}',
  pid INTEGER,
  pid_start_time TEXT,
  owner_pid INTEGER,
  owner_pid_start_time TEXT,
  exec_gen INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE(task_id, step_key)
);
CREATE INDEX IF NOT EXISTS idx_steps_task ON steps(task_id, status);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  tier INTEGER NOT NULL DEFAULT 2,
  target_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  payload_sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  decided_by TEXT,
  decision_note TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, expires_at);

CREATE TABLE IF NOT EXISTS cooldowns (
  member TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'default',
  reason TEXT NOT NULL DEFAULT '',
  until_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (member, channel)
);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  action TEXT NOT NULL,
  tier INTEGER NOT NULL DEFAULT 2,
  actor TEXT NOT NULL DEFAULT 'system',
  target_id TEXT NOT NULL DEFAULT '',
  approval_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  driver TEXT NOT NULL,
  family TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 50,
  roles_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'unknown',
  fail_streak INTEGER NOT NULL DEFAULT 0,
  last_probe_at TEXT,
  last_error TEXT
);
`;

export const DEFAULT_CODYNC_ROLE_BOTS = Object.freeze({
  implementer: 'Coder',
  tester: 'Coder',
  reviewer: 'Reviewer',
  planner: 'Researcher',
  researcher: 'Researcher',
  synthesizer: 'Reviewer',
});

const DEFAULT_AGENTS = Object.freeze([
  { id: 'codex', name: 'Codex CLI', driver: 'codex-cli', family: 'openai', priority: 10, roles: ['implementer', 'planner', 'reviewer', 'tester'], capabilities: ['local_fs', 'coding', 'testing', 'review'] },
  { id: 'claude', name: 'Claude CLI', driver: 'claude-cli', family: 'anthropic', priority: 20, roles: ['implementer', 'planner', 'reviewer', 'synthesizer'], capabilities: ['local_fs', 'coding', 'review', 'ui', 'synthesis'] },
  { id: 'gemini', name: 'Gemini CLI', driver: 'gemini-cli', family: 'google', priority: 25, roles: ['implementer', 'planner', 'reviewer', 'researcher'], capabilities: ['local_fs', 'coding', 'review', 'research'] },
  { id: 'dsh', name: 'WSL DSH', driver: 'dsh-baton', family: 'multi', priority: 30, roles: ['tester', 'implementer', 'reviewer', 'researcher'], capabilities: ['local_linux', 'testing', 'coding', 'background'] },
  { id: 'codync', name: 'Codync Bot Host', driver: 'codync-acp', family: 'multi', priority: 35, roles: ['implementer', 'planner', 'reviewer', 'researcher'], capabilities: ['isolated_bot', 'coding', 'remote_relay'], config: { bot: 'auto', role_bots: DEFAULT_CODYNC_ROLE_BOTS } },
  { id: 'agy', name: 'AGY ACP', driver: 'agy-acp', family: 'google', priority: 40, roles: ['reviewer', 'planner', 'researcher', 'synthesizer'], capabilities: ['review', 'planning', 'research', 'synthesis'] },
  { id: 'codex-cloud', name: 'Codex Cloud', driver: 'codex-cloud', family: 'openai', priority: 45, roles: ['implementer', 'reviewer', 'tester'], capabilities: ['remote_cloud', 'coding', 'pr_diff'] },
  { id: 'muse', name: 'Muse Cloud', driver: 'muse-tailnet', family: 'muse', priority: 50, roles: ['researcher', 'reviewer', 'planner', 'synthesizer'], capabilities: ['research', 'review', 'remote_cloud'] },
  { id: 'jules', name: 'Google Jules', driver: 'jules-cli', family: 'google', priority: 55, roles: ['implementer', 'tester', 'researcher'], capabilities: ['remote_cloud', 'github_repo', 'refactoring'] },
  { id: 'magpie', name: 'Magpie API Pool', driver: 'magpie-api', family: 'api-pool', priority: 60, roles: ['researcher', 'reviewer', 'synthesizer'], capabilities: ['api_key_pool', 'research', 'review'] },
  { id: 'dots', name: 'OpenAI Dots (GitHub Bus)', driver: 'dots-github', family: 'openai', priority: 65, roles: ['researcher', 'planner', 'implementer', 'reviewer'], capabilities: ['remote_cloud', 'github_bus', 'async_handoff'] },
]);

export function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  // Safe additive column checks for existing v10.db instances
  const taskCols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
  if (!taskCols.has('boot_id')) db.exec('ALTER TABLE tasks ADD COLUMN boot_id TEXT');
  if (!taskCols.has('owner_pid')) db.exec('ALTER TABLE tasks ADD COLUMN owner_pid INTEGER');
  if (!taskCols.has('owner_pid_start_time')) db.exec('ALTER TABLE tasks ADD COLUMN owner_pid_start_time TEXT');
  if (!taskCols.has('exec_gen')) db.exec('ALTER TABLE tasks ADD COLUMN exec_gen INTEGER NOT NULL DEFAULT 0');
  if (!taskCols.has('remote_active')) db.exec('ALTER TABLE tasks ADD COLUMN remote_active INTEGER NOT NULL DEFAULT 0');
  const stepCols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
  if (!stepCols.has('owner_pid')) db.exec('ALTER TABLE steps ADD COLUMN owner_pid INTEGER');
  if (!stepCols.has('owner_pid_start_time')) db.exec('ALTER TABLE steps ADD COLUMN owner_pid_start_time TEXT');
  if (!stepCols.has('exec_gen')) db.exec('ALTER TABLE steps ADD COLUMN exec_gen INTEGER NOT NULL DEFAULT 0');
  // H-06: Backfill remote_active=1 for legacy migrated DBs that already have dispatched remote tasks
  db.exec("UPDATE tasks SET remote_active = 1 WHERE status = 'dispatched' AND external_id IS NOT NULL AND remote_active = 0");
  // N-01: Deduplicate any legacy duplicate dispatched steps per (task_id, exec_gen), then enforce uniqueness via partial index
  db.prepare(`UPDATE steps SET status = 'superseded', finished_at = COALESCE(finished_at, started_at, ?)
    WHERE status = 'dispatched' AND rowid NOT IN (
      SELECT MAX(rowid) FROM steps WHERE status = 'dispatched' GROUP BY task_id, exec_gen
    )`).run(nowIso());
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_steps_one_dispatched_per_gen ON steps(task_id, exec_gen) WHERE status = 'dispatched'");
  seedDefaultAgents(db);
  return db;
}

function seedDefaultAgents(db) {
  const ins = db.prepare(`INSERT OR IGNORE INTO agents (id, name, driver, family, priority, roles_json, capabilities_json, config_json, enabled, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'unknown')`);
  for (const a of DEFAULT_AGENTS) {
    ins.run(a.id, a.name, a.driver, a.family, a.priority, JSON.stringify(a.roles), JSON.stringify(a.capabilities), JSON.stringify(a.config || {}));
  }
  // Idempotent migration for pre-v11.1 DBs whose codync row only had legacy default {"bot":"Coder"} or {} without role_bots
  const codyncRow = db.prepare("SELECT roles_json, config_json FROM agents WHERE id = 'codync'").get();
  if (codyncRow) {
    const roles = safeJsonParse(codyncRow.roles_json, []);
    const cfg = safeJsonParse(codyncRow.config_json, {}) || {};
    let changed = false;
    const nextRoles = Array.isArray(roles) ? [...roles] : [];
    if (!nextRoles.includes('reviewer')) { nextRoles.push('reviewer'); changed = true; }
    const nextCfg = { ...cfg };
    if (!nextCfg.role_bots && (!nextCfg.bot || nextCfg.bot === 'Coder')) {
      nextCfg.bot = 'auto';
      nextCfg.role_bots = { ...DEFAULT_CODYNC_ROLE_BOTS };
      changed = true;
    }
    if (changed) {
      db.prepare("UPDATE agents SET roles_json = ?, config_json = ? WHERE id = 'codync'")
        .run(JSON.stringify(nextRoles), JSON.stringify(nextCfg));
    }
  }
}

export function runInTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export function kvGet(db, key, fallback = null) {
  const row = db.prepare('SELECT value_json FROM kv WHERE key = ?').get(key);
  return row ? safeJsonParse(row.value_json, fallback) : fallback;
}

export function kvSet(db, key, value) {
  const ts = nowIso();
  db.prepare('INSERT INTO kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at')
    .run(key, boundedJson(value, 32768), ts);
}

export function kvSetLossless(db, key, value, { maxBytes = 262144, errorCode = 'KV_PAYLOAD_TOO_LARGE' } = {}) {
  const raw = JSON.stringify(value ?? null);
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > maxBytes) {
    throw makeError(errorCode, `KV payload for "${key}" (${bytes} bytes) exceeds lossless maximum ${maxBytes} bytes`, { status_code: 400 });
  }
  const ts = nowIso();
  db.prepare('INSERT INTO kv (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at')
    .run(key, raw, ts);
}

export function getActiveCooldown(db, member, channel = 'default', now = nowIso()) {
  const row = db.prepare('SELECT * FROM cooldowns WHERE member = ? AND channel IN (?, ?) AND until_at > ? ORDER BY until_at DESC LIMIT 1')
    .get(member, channel, 'default', now);
  return row || null;
}

export function setCooldown(db, member, seconds, reason = 'rate_limited', channel = 'default') {
  const sec = Math.max(10, Math.min(7 * 86400, Math.round(Number(seconds) || 120)));
  const until = new Date(Date.now() + sec * 1000).toISOString();
  const ts = nowIso();
  const cleanReason = String(reason || '').slice(0, 240);
  db.prepare(`INSERT INTO cooldowns (member, channel, reason, until_at, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(member, channel) DO UPDATE SET
      reason = CASE WHEN excluded.until_at >= cooldowns.until_at THEN excluded.reason ELSE cooldowns.reason END,
      until_at = CASE WHEN excluded.until_at > cooldowns.until_at THEN excluded.until_at ELSE cooldowns.until_at END,
      updated_at = excluded.updated_at`)
    .run(member, channel, cleanReason, until, ts);
  const effective = db.prepare('SELECT member, channel, reason, until_at FROM cooldowns WHERE member = ? AND channel = ?').get(member, channel);
  return effective || { member, channel, reason: cleanReason, until_at: until };
}

export function clearExpiredCooldowns(db, now = nowIso()) {
  const r = db.prepare('DELETE FROM cooldowns WHERE until_at <= ?').run(now);
  return Number(r.changes || 0);
}

export function appendAuditRow(db, { action, tier = 2, actor = 'system', targetId = '', approvalId = null, detail = {} }) {
  const last = db.prepare('SELECT entry_hash FROM audit ORDER BY id DESC LIMIT 1').get();
  const prevHash = last?.entry_hash || 'GENESIS';
  const ts = nowIso();
  const detailJson = boundedJson(detail, 16384);
  const entryHash = sha256Hex(`${prevHash}|${ts}|${action}|${tier}|${actor}|${targetId}|${approvalId || ''}|${detailJson}`);
  const r = db.prepare('INSERT INTO audit (ts, action, tier, actor, target_id, approval_id, detail_json, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(ts, action, tier, actor, targetId, approvalId, detailJson, prevHash, entryHash);
  return { id: Number(r.lastInsertRowid), ts, prev_hash: prevHash, entry_hash: entryHash };
}

export function recordAudit(db, entry) {
  return runInTx(db, () => appendAuditRow(db, entry));
}

export function verifyAuditChain(db) {
  const rows = db.prepare('SELECT * FROM audit ORDER BY id ASC').all();
  let expectedPrev = 'GENESIS';
  for (const row of rows) {
    if (row.prev_hash !== expectedPrev) return { ok: false, broken_at: row.id, reason: 'prev_hash_mismatch' };
    const expect = sha256Hex(`${row.prev_hash}|${row.ts}|${row.action}|${row.tier}|${row.actor}|${row.target_id}|${row.approval_id || ''}|${row.detail_json}`);
    if (row.entry_hash !== expect) return { ok: false, broken_at: row.id, reason: 'entry_hash_mismatch' };
    expectedPrev = row.entry_hash;
  }
  return { ok: true, count: rows.length, tip_hash: expectedPrev };
}

export function listAgents(db, { onlyEnabled = false } = {}) {
  const sql = onlyEnabled ? 'SELECT * FROM agents WHERE enabled = 1 ORDER BY priority ASC, id ASC' : 'SELECT * FROM agents ORDER BY priority ASC, id ASC';
  return db.prepare(sql).all().map((a) => ({
    ...a,
    enabled: Boolean(a.enabled),
    roles: safeJsonParse(a.roles_json, []),
    capabilities: safeJsonParse(a.capabilities_json, []),
    config: safeJsonParse(a.config_json, {}),
  }));
}
