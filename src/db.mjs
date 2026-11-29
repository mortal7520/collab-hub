import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, DESKTOP_FRESHNESS_TTL_MS, MEMBERS, assertValidAgentId } from './config.mjs';
import { hubBus } from './event-bus.mjs';
import { ensureRecipesTable } from './recipes.mjs';
import { ensureAgentsTable, listAgents } from './registry.mjs';

export function openHubDb(dbPath = DB_PATH) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 8000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec('PRAGMA cache_size = -16000;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  return db;
}

const READONLY_FALLBACK_CODES = new Set([5, 8, 10, 14]); // SQLITE_BUSY, SQLITE_READONLY, SQLITE_IOERR, SQLITE_CANTOPEN

/**
 * Fast read-only handle for HUD / TUI renderers.
 * - Returns `null` when the DB does not exist yet (never silently creates or migrates a DB!).
 * - Narrows fallback strictly to I/O/lock/readonly SQLite primary error codes, and tags
 *   the immutable fallback handle with `__collabHubSnapshot = true` so UIs display a snapshot badge.
 */
export function openHubDbReadOnly(dbPath = DB_PATH) {
  if (!fs.existsSync(dbPath)) return null;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    db.prepare('SELECT 1').get();
    db.__collabHubSnapshot = false;
    return db;
  } catch (err) {
    const primaryCode = Number(err?.errcode || 0) & 0xff;
    if (err?.code === 'ERR_SQLITE_ERROR' && READONLY_FALLBACK_CODES.has(primaryCode)) {
      const normalized = dbPath.replaceAll('\\', '/');
      const uri = `file:${encodeURI(normalized).replaceAll('#', '%23').replaceAll('?', '%3F')}?immutable=1`;
      const db = new DatabaseSync(uri, { readOnly: true });
      db.prepare('SELECT 1').get();
      db.__collabHubSnapshot = true;
      return db;
    }
    throw err;
  }
}

/**
 * Cross-platform PID liveness probe (treats EPERM as alive, ESRCH as dead).
 */
export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function ensureColumn(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

const SCHEMA_VERSION = 310;

function initSchema(db) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const currentVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
    db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      batch_id TEXT,
      parent_task_id TEXT,
      project_dir TEXT NOT NULL,
      member TEXT NOT NULL,
      role TEXT NOT NULL,
      channel TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      state TEXT NOT NULL,
      external_id TEXT,
      session_id TEXT,
      reply_generation INTEGER,
      payload_sha256 TEXT,
      worktree_path TEXT,
      branch_name TEXT,
      result_text TEXT,
      evidence_json TEXT,
      error_code TEXT,
      error_message TEXT,
      meta_json TEXT,
      mail_message_id TEXT,
      dispatch_token TEXT,
      attempted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
    CREATE INDEX IF NOT EXISTS idx_tasks_member ON tasks(member);
    CREATE INDEX IF NOT EXISTS idx_tasks_batch ON tasks(batch_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_poll ON tasks(state, channel, updated_at ASC);
    CREATE INDEX IF NOT EXISTS idx_tasks_batch_created ON tasks(batch_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS member_status (
      member TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      state TEXT NOT NULL,
      cooldown_until TEXT,
      cooldown_reason TEXT,
      cooldown_channel TEXT,
      sessions_json TEXT,
      detail TEXT,
      checked_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS worktrees (
      task_id TEXT PRIMARY KEY,
      repo_dir TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      wsl_path TEXT NOT NULL,
      branch_name TEXT NOT NULL,
      member TEXT NOT NULL,
      base_ref TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT 'coordinator',
      file_path TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project, slug)
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL,
      payload_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);
    CREATE INDEX IF NOT EXISTS idx_events_type_id ON events(event_type, id DESC);

    CREATE TABLE IF NOT EXISTS task_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      stream TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_logs_task_id ON task_logs(task_id, id ASC);

    CREATE TABLE IF NOT EXISTS workflow_plans (
      batch_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      project_dir TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      plan_sha256 TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS incident_lessons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint TEXT NOT NULL UNIQUE,
      project TEXT NOT NULL DEFAULT '*',
      member TEXT NOT NULL DEFAULT '*',
      role TEXT NOT NULL DEFAULT '*',
      error_code TEXT NOT NULL DEFAULT '',
      pattern TEXT NOT NULL,
      guardrail TEXT NOT NULL,
      hits INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      auto_learned INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_incident_lessons_active ON incident_lessons(active, updated_at DESC);

    CREATE TABLE IF NOT EXISTS self_improve_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mode TEXT NOT NULL,
      before_score INTEGER NOT NULL,
      after_score INTEGER NOT NULL,
      findings_count INTEGER NOT NULL,
      healed_count INTEGER NOT NULL,
      recorded_lessons INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL,
      actions_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mcp_servers (
      server_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      transport TEXT NOT NULL,
      command TEXT,
      args_json TEXT NOT NULL DEFAULT '[]',
      url TEXT,
      env_keys_json TEXT NOT NULL DEFAULT '[]',
      header_keys_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      group_name TEXT NOT NULL DEFAULT 'default',
      source TEXT NOT NULL DEFAULT 'registered',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_probe_ok INTEGER,
      last_probe_tools_count INTEGER,
      last_probe_tools_json TEXT,
      last_probe_detail TEXT,
      last_probed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS worktree_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      line_no INTEGER,
      side TEXT NOT NULL DEFAULT 'new',
      author TEXT NOT NULL DEFAULT 'reviewer',
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      rework_task_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wt_comments_task ON worktree_comments(task_id, status, id ASC);

    CREATE TABLE IF NOT EXISTS merge_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL UNIQUE,
      repo_dir TEXT NOT NULL,
      branch_name TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      base_ref TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 100,
      status TEXT NOT NULL DEFAULT 'queued',
      verify_preset TEXT NOT NULL DEFAULT 'auto',
      check_summary TEXT,
      conflict_files_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_merge_queue_order ON merge_queue(status, priority ASC, id ASC);

    CREATE TABLE IF NOT EXISTS collab_rooms (
      room_id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      room_dir TEXT NOT NULL,
      goal TEXT,
      agents_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS room_claims (
      claim_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      path_glob TEXT NOT NULL,
      owner_agent TEXT NOT NULL,
      task_scope TEXT NOT NULL DEFAULT '',
      lease_expires_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_room_claims_room_status ON room_claims(room_id, status);

    CREATE TABLE IF NOT EXISTS room_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'note',
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_room_log_room ON room_log(room_id, id DESC);

    CREATE TABLE IF NOT EXISTS shared_artifacts (
      artifact_id TEXT PRIMARY KEY,
      room_id TEXT,
      project TEXT,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'text/plain',
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      content TEXT NOT NULL,
      author TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      expires_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_shared_artifacts_created ON shared_artifacts(created_at DESC);

    CREATE TABLE IF NOT EXISTS budget_policies (
      policy_id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      daily_token_limit INTEGER,
      daily_call_limit INTEGER,
      soft_warn_pct INTEGER NOT NULL DEFAULT 80,
      on_exceed TEXT NOT NULL DEFAULT 'warn',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS automation_triggers (
      trigger_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'interval',
      action TEXT NOT NULL,
      interval_sec INTEGER,
      event_match TEXT,
      config_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      last_status TEXT,
      last_summary TEXT,
      run_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS consensus_rounds (
      round_id TEXT PRIMARY KEY,
      room_id TEXT,
      topic TEXT NOT NULL,
      members_json TEXT NOT NULL DEFAULT '[]',
      votes_json TEXT NOT NULL DEFAULT '[]',
      verdict_json TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhooks (
      webhook_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      format TEXT NOT NULL DEFAULT 'generic',
      url TEXT NOT NULL,
      secret_env TEXT,
      events_json TEXT NOT NULL DEFAULT '["*"]',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_status INTEGER,
      last_error TEXT,
      last_sent_at TEXT,
      delivery_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS client_usage_telemetry (
      client_id TEXT PRIMARY KEY,
      client_name TEXT NOT NULL,
      client_version TEXT,
      transport TEXT NOT NULL DEFAULT 'stdio',
      profile TEXT NOT NULL DEFAULT 'full',
      mcp_calls INTEGER NOT NULL DEFAULT 0,
      mcp_errors INTEGER NOT NULL DEFAULT 0,
      mcp_bytes_in INTEGER NOT NULL DEFAULT 0,
      mcp_bytes_out INTEGER NOT NULL DEFAULT 0,
      est_mcp_tokens INTEGER NOT NULL DEFAULT 0,
      last_tool TEXT,
      last_seen_at TEXT NOT NULL,
      first_seen_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS improvement_items (
      item_id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'medium',
      project TEXT NOT NULL DEFAULT '*',
      component TEXT NOT NULL DEFAULT '*',
      title TEXT NOT NULL,
      evidence_summary TEXT,
      root_cause TEXT,
      proposed_fix TEXT,
      occurrences INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'open',
      linked_lesson_id INTEGER,
      linked_worktree_id TEXT,
      linked_task_id TEXT,
      before_metric_json TEXT,
      after_metric_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_improvement_status ON improvement_items(status, severity, updated_at DESC);

    CREATE TABLE IF NOT EXISTS agent_skill_calibration (
      member TEXT NOT NULL,
      category TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      delta INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (member, category)
    );
  `);

  // Safe forward-compatible migrations for existing hub.db
  ensureColumn(db, 'consensus_rounds', 'dispatched_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'consensus_rounds', 'synced_task_ids_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'tasks', 'mail_message_id', 'TEXT');
  ensureColumn(db, 'tasks', 'dispatch_token', 'TEXT');
  ensureColumn(db, 'tasks', 'attempted_at', 'TEXT');
  ensureColumn(db, 'tasks', 'depends_on_json', 'TEXT');
  ensureColumn(db, 'tasks', 'owner_pid', 'INTEGER');
  ensureColumn(db, 'mcp_servers', 'group_name', "TEXT NOT NULL DEFAULT 'default'");
  ensureColumn(db, 'tasks', 'owner_token', 'TEXT');
  ensureColumn(db, 'tasks', 'cancel_requested_at', 'TEXT');
  ensureColumn(db, 'tasks', 'cancel_reason', 'TEXT');
  ensureColumn(db, 'member_status', 'cooldown_channel', 'TEXT');
  ensureColumn(db, 'worktrees', 'reviewed_head_sha', 'TEXT');
  ensureColumn(db, 'worktrees', 'verified_head_sha', 'TEXT');
  ensureColumn(db, 'worktrees', 'verify_status', 'TEXT');
  ensureColumn(db, 'worktrees', 'verify_summary', 'TEXT');
  ensureColumn(db, 'workflow_plans', 'plan_sha256', 'TEXT');
  ensureColumn(db, 'room_claims', 'task_scope', "TEXT NOT NULL DEFAULT ''");

  // Enable FTS5 virtual table for memory_notes (atomically rebuilt inside schema version migration)
  try {
    const hadFts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_notes_fts'").get());
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_notes_fts USING fts5(
        project, slug, title, tags, content,
        content='memory_notes',
        content_rowid='id'
      );
      CREATE TRIGGER IF NOT EXISTS memory_notes_ai AFTER INSERT ON memory_notes BEGIN
        INSERT INTO memory_notes_fts(rowid, project, slug, title, tags, content)
        VALUES (new.id, new.project, new.slug, new.title, new.tags, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS memory_notes_ad AFTER DELETE ON memory_notes BEGIN
        INSERT INTO memory_notes_fts(memory_notes_fts, rowid, project, slug, title, tags, content)
        VALUES ('delete', old.id, old.project, old.slug, old.title, old.tags, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS memory_notes_au AFTER UPDATE ON memory_notes BEGIN
        INSERT INTO memory_notes_fts(memory_notes_fts, rowid, project, slug, title, tags, content)
        VALUES ('delete', old.id, old.project, old.slug, old.title, old.tags, old.content);
        INSERT INTO memory_notes_fts(rowid, project, slug, title, tags, content)
        VALUES (new.id, new.project, new.slug, new.title, new.tags, new.content);
      END;
    `);
    if (!hadFts || currentVersion < SCHEMA_VERSION) {
      db.exec("INSERT INTO memory_notes_fts(memory_notes_fts) VALUES('rebuild');");
    }
  } catch {
    // Graceful fallback if FTS5 unavailable
  }

  // Seed dynamic agents table + built-in prompt recipes
  ensureAgentsTable(db);
  ensureRecipesTable(db);

  // Drop unused empty legacy prototype tables if they exist with 0 rows
  if (currentVersion < 310) {
    for (const legacyTable of ['approval_requests', 'blackboard_entries']) {
      try {
        const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(legacyTable);
        if (exists) {
          const rowCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${legacyTable}"`).get()?.c || 0);
          if (rowCount === 0) db.exec(`DROP TABLE "${legacyTable}";`);
        }
      } catch { /* ignore if locked */ }
    }
  }

  if (currentVersion < SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }
  db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}

/**
 * Bounded retention budget for append-only `events` and `task_logs` tables so long-running hubs
 * never bloat SQLite unboundedly.
 */
export function pruneRetentionTables(db, { maxEvents = 10000, maxLogs = 20000, maxDeletePerCall = 500 } = {}) {
  let prunedEvents = 0;
  let prunedLogs = 0;
  const batchCap = Math.max(1, Math.min(5000, Number(maxDeletePerCall) || 500));
  try {
    const evCut = db.prepare('SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?').get(maxEvents);
    if (evCut?.id) {
      // Never delete events belonging to non-terminal tasks, and cap deletion per call to `batchCap` rows
      prunedEvents = db.prepare(`
        DELETE FROM events
        WHERE id IN (
          SELECT e.id FROM events e
          LEFT JOIN tasks t ON t.task_id = e.task_id
          WHERE e.id <= ?
            AND (e.task_id IS NULL OR t.task_id IS NULL OR t.state IN ('completed', 'failed', 'rerouted', 'cancelled'))
          ORDER BY e.id ASC
          LIMIT ?
        )
      `).run(evCut.id, batchCap).changes || 0;
    }
  } catch { /* best-effort */ }
  try {
    const logCut = db.prepare('SELECT id FROM task_logs ORDER BY id DESC LIMIT 1 OFFSET ?').get(maxLogs);
    if (logCut?.id) {
      prunedLogs = db.prepare(`
        DELETE FROM task_logs
        WHERE id IN (
          SELECT l.id FROM task_logs l
          LEFT JOIN tasks t ON t.task_id = l.task_id
          WHERE l.id <= ?
            AND (t.task_id IS NULL OR t.state IN ('completed', 'failed', 'rerouted', 'cancelled'))
          ORDER BY l.id ASC
          LIMIT ?
        )
      `).run(logCut.id, batchCap).changes || 0;
    }
  } catch { /* best-effort */ }
  return { pruned_events: prunedEvents, pruned_logs: prunedLogs };
}

/**
 * Best-effort audit logging: never throws into a caller after an external dispatch succeeded.
 * Publishes real-time event onto hubBus for SSE subscribers (carrying event_id for cross-process dedupe).
 */
export function logEvent(db, { taskId = null, eventType, actor = 'collab-hub', payload = null }) {
  try {
    const now = new Date().toISOString();
    const res = db.prepare(`
      INSERT INTO events (task_id, event_type, actor, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(taskId, eventType, actor, payload ? JSON.stringify(payload) : null, now);
    const eventId = Number(res.lastInsertRowid || 0);
    hubBus.publish(eventType, { id: eventId, task_id: taskId, actor, payload, created_at: now, source_pid: process.pid });
    return eventId;
  } catch (err) {
    console.error(`[collab-hub] best-effort logEvent failed (${eventType}): ${err.message}`);
    return 0;
  }
}

export function getMemberStatuses(db, { desktopTtlMs = DESKTOP_FRESHNESS_TTL_MS } = {}) {
  const agents = listAgents(db);
  const statusRows = new Map(db.prepare('SELECT * FROM member_status').all().map((r) => [r.member, r]));
  const nowMs = Date.now();

  return agents.map((agent) => {
    const r = statusRows.get(agent.id) || {
      member: agent.id,
      channel: agent.defaultChannel,
      state: 'unknown',
      cooldown_until: null,
      cooldown_reason: null,
      cooldown_channel: null,
      sessions_json: '[]',
      detail: 'Not probed yet',
      checked_at: agent.updated_at,
    };
    const cooldownUntilMs = r.cooldown_until ? Date.parse(r.cooldown_until) : 0;
    const cooldownActive = Number.isFinite(cooldownUntilMs) && cooldownUntilMs > nowMs;
    const cooldownChannel = cooldownActive ? (r.cooldown_channel || null) : null;
    const cooldownAppliesToCurrent = cooldownActive && (!cooldownChannel || cooldownChannel === r.channel);

    const checkedMs = Date.parse(r.checked_at || '');
    const ageMs = Number.isFinite(checkedMs) ? Math.max(0, nowMs - checkedMs) : Infinity;
    const isDesktopSnap = r.channel === 'desktop-native';
    const isStale = isDesktopSnap && ['online', 'idle'].includes(r.state) && ageMs > desktopTtlMs;

    let effectiveState = r.state;
    if (cooldownAppliesToCurrent) effectiveState = 'cooldown';
    else if (isStale) effectiveState = 'stale';

    let sessions = [];
    try { sessions = JSON.parse(r.sessions_json || '[]'); } catch { sessions = []; }
    return {
      member: agent.id,
      name: agent.name,
      driver: agent.driver,
      builtin: agent.builtin,
      channel: r.channel,
      state: effectiveState,
      raw_state: r.state,
      is_stale: isStale,
      age_s: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null,
      in_cooldown: cooldownAppliesToCurrent,
      cli_in_cooldown: cooldownActive && cooldownChannel === 'claude-cli',
      cooldown_channel: cooldownChannel,
      cooldown_until: cooldownActive ? r.cooldown_until : null,
      cooldown_remaining_s: cooldownActive ? Math.ceil((cooldownUntilMs - nowMs) / 1000) : 0,
      cooldown_reason: cooldownActive ? r.cooldown_reason : null,
      sessions,
      detail: isStale ? `${r.detail || ''} (快照已过期 ${Math.round(ageMs / 60000)}m，需协调器刷新)`.trim() : r.detail,
      checked_at: r.checked_at,
      roles: agent.roles,
      capabilities: agent.capabilities,
      config: agent.config,
    };
  });
}

export function isRegisteredAgent(db, member) {
  if (typeof member !== 'string') return false;
  return Boolean(db.prepare('SELECT 1 FROM agents WHERE agent_id = ? AND enabled = 1').get(member));
}

export function upsertMemberStatus(db, {
  member, channel, state, sessions, detail,
  cooldownUntil = undefined, cooldownReason = undefined, cooldownChannel = undefined,
}) {
  assertValidAgentId(member);
  if (!isRegisteredAgent(db, member)) throw new Error(`Unknown or disabled agent: ${member}`);
  const now = new Date().toISOString();
  const hasCdUntil = cooldownUntil !== undefined ? 1 : 0;
  const hasCdReason = cooldownReason !== undefined ? 1 : 0;
  const hasCdChan = cooldownChannel !== undefined ? 1 : 0;
  const hasSessions = sessions !== undefined ? 1 : 0;
  db.prepare(`
    INSERT INTO member_status (member, channel, state, cooldown_until, cooldown_reason, cooldown_channel, sessions_json, detail, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(member) DO UPDATE SET
      channel = excluded.channel,
      state = CASE
        WHEN ? = 0 AND member_status.state = 'cooldown'
          AND member_status.cooldown_until IS NOT NULL AND member_status.cooldown_until > excluded.checked_at
          AND (member_status.cooldown_channel IS NULL OR member_status.cooldown_channel = excluded.channel)
        THEN 'cooldown' ELSE excluded.state END,
      cooldown_until = CASE WHEN ? = 1 THEN excluded.cooldown_until ELSE member_status.cooldown_until END,
      cooldown_reason = CASE WHEN ? = 1 THEN excluded.cooldown_reason ELSE member_status.cooldown_reason END,
      cooldown_channel = CASE WHEN ? = 1 THEN excluded.cooldown_channel ELSE member_status.cooldown_channel END,
      sessions_json = CASE WHEN ? = 1 THEN excluded.sessions_json ELSE member_status.sessions_json END,
      detail = excluded.detail,
      checked_at = excluded.checked_at
  `).run(
    member, channel, state,
    hasCdUntil ? cooldownUntil : null,
    hasCdReason ? cooldownReason : null,
    hasCdChan ? cooldownChannel : null,
    hasSessions ? JSON.stringify(sessions) : '[]',
    detail ?? '', now,
    hasCdUntil, hasCdUntil, hasCdReason, hasCdChan, hasSessions,
  );
}

export function setMemberCooldown(db, member, seconds, reason, channel = null) {
  assertValidAgentId(member);
  if (!isRegisteredAgent(db, member)) throw new Error(`Unknown or disabled agent: ${member}`);
  const boundedSec = Math.max(10, Math.min(86400, Number(seconds) || 1800));
  const until = new Date(Date.now() + boundedSec * 1000).toISOString();
  const existing = db.prepare('SELECT * FROM member_status WHERE member = ?').get(member);
  const scopedChannel = channel || (member === 'claude' ? 'claude-cli' : (existing?.channel || MEMBERS[member]?.defaultChannel || 'unknown'));
  const preserveDesktopOnline = member === 'claude' && existing?.channel === 'desktop-native' && existing?.state === 'online' && scopedChannel === 'claude-cli';
  upsertMemberStatus(db, {
    member,
    channel: preserveDesktopOnline ? 'desktop-native' : scopedChannel,
    state: preserveDesktopOnline ? 'online' : 'cooldown',
    cooldownUntil: until,
    cooldownReason: String(reason || 'Manual cooldown').slice(0, 300),
    cooldownChannel: scopedChannel,
    detail: preserveDesktopOnline
      ? `${existing.detail} (CLI in cooldown until ${until})`
      : `Cooldown [${scopedChannel}] until ${until}: ${reason}`,
  });
  logEvent(db, { eventType: 'member.cooldown_set', actor: member, payload: { seconds: boundedSec, until, channel: scopedChannel, reason } });
  return { member, channel: scopedChannel, cooldown_until: until, seconds: boundedSec, reason };
}

const PASSIVE_HEARTBEAT_LAST = new Map();

/**
 * Passively refresh an active Desktop host member (`agy` | `codex` | `claude`) when
 * its MCP client communicates with CollabHub, preventing artificial `stale` drift.
 * Throttled to once every 60s per member and never overwrites active cooldowns.
 */
export function touchPassiveDesktopHeartbeat(db, memberId, clientName = '') {
  if (!db || !['agy', 'codex', 'claude'].includes(memberId)) return false;
  const nowMs = Date.now();
  const prevMs = PASSIVE_HEARTBEAT_LAST.get(memberId) || 0;
  if (nowMs - prevMs < 60000) return false;
  if (!isRegisteredAgent(db, memberId)) return false;
  const existing = db.prepare('SELECT * FROM member_status WHERE member = ?').get(memberId);
  if (existing?.cooldown_until && Date.parse(existing.cooldown_until) > nowMs && existing.state === 'cooldown') {
    return false;
  }
  PASSIVE_HEARTBEAT_LAST.set(memberId, nowMs);
  upsertMemberStatus(db, {
    member: memberId,
    channel: 'desktop-native',
    state: 'online',
    detail: clientName
      ? `Active Desktop MCP session (${String(clientName).slice(0, 60)})`
      : 'Active Desktop MCP session (passive heartbeat)',
  });
  return true;
}

export function clearMemberCooldown(db, member) {
  assertValidAgentId(member);
  if (!isRegisteredAgent(db, member)) throw new Error(`Unknown or disabled agent: ${member}`);
  const existing = db.prepare('SELECT * FROM member_status WHERE member = ?').get(member);
  upsertMemberStatus(db, {
    member,
    channel: existing?.channel || MEMBERS[member]?.defaultChannel || 'unknown',
    state: existing?.state === 'cooldown' ? 'unknown' : (existing?.state || 'unknown'),
    cooldownUntil: null,
    cooldownReason: null,
    cooldownChannel: null,
    detail: 'Cooldown cleared; ready for re-probe',
  });
  logEvent(db, { eventType: 'member.cooldown_cleared', actor: member });
  return { member, cleared: true };
}

export function parseTaskRow(row) {
  if (!row) return null;
  let evidence = null;
  let meta = null;
  let dependsOn = [];
  try { evidence = row.evidence_json ? JSON.parse(row.evidence_json) : null; } catch { evidence = null; }
  try { meta = row.meta_json ? JSON.parse(row.meta_json) : null; } catch { meta = null; }
  try { dependsOn = row.depends_on_json ? JSON.parse(row.depends_on_json) : []; } catch { dependsOn = []; }
  return {
    task_id: row.task_id,
    batch_id: row.batch_id,
    parent_task_id: row.parent_task_id,
    depends_on: Array.isArray(dependsOn) ? dependsOn : [],
    project_dir: row.project_dir,
    member: row.member,
    role: row.role,
    channel: row.channel,
    title: row.title,
    prompt: row.prompt,
    state: row.state,
    external_id: row.external_id,
    session_id: row.session_id,
    reply_generation: row.reply_generation,
    payload_sha256: row.payload_sha256,
    worktree_path: row.worktree_path,
    branch_name: row.branch_name,
    mail_message_id: row.mail_message_id ?? null,
    dispatch_token: row.dispatch_token ?? null,
    attempted_at: row.attempted_at ?? null,
    owner_pid: row.owner_pid ?? null,
    owner_token: row.owner_token ?? null,
    cancel_requested_at: row.cancel_requested_at ?? null,
    cancel_reason: row.cancel_reason ?? null,
    result_text: row.result_text,
    evidence,
    error_code: row.error_code,
    error_message: row.error_message,
    meta,
    created_at: row.created_at,
    updated_at: row.updated_at,
    completed_at: row.completed_at,
  };
}
