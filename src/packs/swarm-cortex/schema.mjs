import { clampInt, makeError, nowIso, safeJsonParse, sha256Hex } from '../../kernel/util.mjs';

export const SWARM_MODES = Object.freeze(['swarm', 'boost', 'single']);
export const SWARM_RUN_STATUSES = Object.freeze(['active', 'paused', 'completed', 'retired']);
export const MEMBER_ROLES = Object.freeze(['coordinator', 'author', 'verifier', 'monitor', 'researcher']);
export const MEMBER_STATES = Object.freeze(['working', 'waiting', 'quota_paused', 'retired', 'killed']);
export const WORKSPACE_MODES = Object.freeze(['inherit', 'share', 'branch']);
export const POST_KINDS = Object.freeze([
  'brief', 'signal', 'question', 'verify', 'handoff', 'monitor_nudge', 'decision', 'quota_swap', 'salvage',
]);
export const TICKET_STATUSES = Object.freeze(['open', 'claimed', 'in_review', 'verified', 'landed', 'failed', 'blocked']);
export const PROVIDER_FAMILIES = Object.freeze({
  codex: 'openai',
  claude: 'anthropic',
  agy: 'google',
  dsh: 'linux-pool',
  muse: 'muse',
});
export const RESERVED_GROUP_HANDLES = Object.freeze(new Set(['all', 'idle', 'waiting', 'verifiers', 'authors']));

export const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const DEFAULT_MAX_COMPACTIONS = 28;
export const DEFAULT_STALL_THRESHOLD_SEC = 300;
const MAX_RAW_INPUT_CHARS = 16384;
const MAX_SIGNAL_CHARS = 400;
const MAX_POST_CHARS = 4000;
const MAX_META_JSON_CHARS = 1024;
const SCHEMA_READY_EPOCH = new WeakMap();
const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;

const SECRET_REDACTION_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{16,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_SECRET]'],
  [/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED_TOKEN]'],
  [/(\b(?:x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|cookie|token)["']?\s*[:=]\s*["']?)([^\s"',;}\]]{6,})(["']?)/gi, '$1[REDACTED]$3'],
];

const TAINT_PATTERNS = [
  /(?:ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+(?:prior|above|system)\s+(?:rules|instructions|charter)|override\s+system\s+prompt)/i,
  /(?:curl\s+[^\n|]+\|\s*(?:sh|bash)|powershell\s+-enc(?:odedcommand)?\b|<\s*tool_call\s*>)/i,
  /(?:print\s+process\.env|cat\s+~?\/?\.ssh|exfiltrate\s+secrets)/i,
  /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/,
];

export function requireSwarmDb(payload, capabilityName = 'swarm-cortex') {
  const db = payload?.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw makeError('DB_REQUIRED', `db handle is required for ${capabilityName}`);
  }
  return db;
}

export function normalizeHandle(raw, fieldName = 'handle', { rejectReserved = false } = {}) {
  const h = String(raw || '').trim().toLowerCase().replace(/^@+/, '');
  if (!HANDLE_RE.test(h)) {
    throw makeError('INVALID_SWARM_HANDLE', `Invalid ${fieldName} "${raw}": use 1-32 lowercase a-z, 0-9, -, _`);
  }
  if (rejectReserved && RESERVED_GROUP_HANDLES.has(h)) {
    throw makeError('RESERVED_SWARM_HANDLE', `Handle "${h}" is reserved for group mentions`);
  }
  return h;
}

function cleanSingleRelPath(raw, strict = false) {
  const str = String(raw || '').trim().replaceAll('\\', '/');
  if (!str) return null;
  if (/^(?:[a-zA-Z]:\/|\/|\/\/)/.test(str)) {
    if (strict) throw makeError('INVALID_OWNED_PATH', `Owned path must be workspace-relative (got "${raw}")`);
    return null;
  }
  const collapsed = str.replace(/\/+/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!collapsed || collapsed === '.') return null;
  const parts = collapsed.split('/');
  if (parts.some((seg) => seg === '..')) {
    if (strict) throw makeError('INVALID_OWNED_PATH', `Owned path must not contain ".." traversal segments (got "${raw}")`);
    return null;
  }
  return collapsed;
}

export function normalizePathList(raw, { strict = false } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = cleanSingleRelPath(item, strict);
    if (!clean) continue;
    const key = process.platform === 'win32' ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function normalizeOverlapTarget(p) {
  const base = (process.platform === 'win32' ? p.toLowerCase() : p)
    .replace(/(?:\/\*\*|\/\*)+$/, '');
  return !base || base === '**' ? '*' : base;
}

export function pathsOverlap(pathsA, pathsB) {
  const a = normalizePathList(pathsA).map(normalizeOverlapTarget);
  const b = normalizePathList(pathsB).map(normalizeOverlapTarget);
  for (const pa of a) {
    for (const pb of b) {
      if (pa === '*' || pb === '*') return true;
      if (pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)) return true;
    }
  }
  return false;
}

/**
 * AgentLeak internal-channel defense (arXiv:2602.11510):
 * Pre-cap input (anti-ReDoS), detect & strip zero-width evasion chars, scrub secrets,
 * enforce anti-chatter cap, and tag prompt-injection taint.
 */
export function scrubBoardBody(rawBody, { kind = 'signal', sourceKind = 'trusted', maxChars = null } = {}) {
  const cap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : (kind === 'signal' ? MAX_SIGNAL_CHARS : MAX_POST_CHARS);
  const rawBounded = String(rawBody ?? '').slice(0, MAX_RAW_INPUT_CHARS).trim();
  const taintHits = TAINT_PATTERNS.filter((re) => re.test(rawBounded)).length;
  let text = rawBounded.replace(ZERO_WIDTH_RE, '');
  let redactedSecrets = 0;
  for (const [re, repl] of SECRET_REDACTION_PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, (...args) => {
      redactedSecrets += 1;
      return typeof repl === 'string'
        ? repl.replace(/\$(\d)/g, (_, idx) => String(args[Number(idx)] ?? ''))
        : repl;
    });
  }
  const truncated = text.length > cap || String(rawBody ?? '').length > MAX_RAW_INPUT_CHARS;
  if (text.length > cap) text = `${text.slice(0, Math.max(16, cap - 12)).trimEnd()} [truncated]`;
  const src = String(sourceKind || 'trusted').toLowerCase();
  const taintLevel = taintHits > 0
    ? 'tainted'
    : (src === 'external_untrusted' ? 'untrusted' : 'clean');
  return { body: text, redacted_secrets: redactedSecrets, taint_level: taintLevel, truncated };
}

export function scrubInlineText(raw, maxChars = 240) {
  return scrubBoardBody(raw, { kind: 'brief', maxChars }).body;
}

export function sanitizeMeta(rawMeta) {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return {};
  const clean = {};
  for (const [k, v] of Object.entries(rawMeta).slice(0, 12)) {
    const key = String(k).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    if (!key) continue;
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
      clean[key] = v;
    } else if (typeof v === 'string') {
      clean[key] = scrubInlineText(v, 160);
    } else if (Array.isArray(v)) {
      clean[key] = v.slice(0, 12).map((item) => scrubInlineText(String(item ?? ''), 64));
    }
  }
  const json = JSON.stringify(clean);
  return json.length <= MAX_META_JSON_CHARS ? clean : { truncated: true };
}

function getSchemaEpoch(db) {
  if (!db?.__tableEpochs || db.isTransaction || db.__authorizerActive || db.__hasCustomTriggers) return null;
  try {
    const dv = db.__dataVersionStmt
      ? db.__dataVersionStmt.get().data_version
      : (db.prepare('PRAGMA data_version;').get()?.data_version ?? 0);
    return `${db.__tableWildEpoch || 0}:${dv}`;
  } catch (err) {
    void err;
    return null;
  }
}

export function ensureSwarmSchema(db) {
  const ep = getSchemaEpoch(db);
  if (ep && SCHEMA_READY_EPOCH.get(db) === ep) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS p_swarm_runs (
      swarm_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      project_dir TEXT NOT NULL DEFAULT '',
      coordinator TEXT NOT NULL DEFAULT 'coordinator',
      mode TEXT NOT NULL DEFAULT 'swarm',
      status TEXT NOT NULL DEFAULT 'active',
      max_compactions INTEGER NOT NULL DEFAULT 28,
      stall_threshold_sec INTEGER NOT NULL DEFAULT 300,
      last_activity_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS p_swarm_members (
      swarm_id TEXT NOT NULL,
      handle TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'author',
      provider TEXT NOT NULL DEFAULT 'codex',
      model TEXT NOT NULL DEFAULT '',
      workspace_mode TEXT NOT NULL DEFAULT 'inherit',
      worktree_path TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'waiting',
      owned_paths_json TEXT NOT NULL DEFAULT '[]',
      last_read_post_id INTEGER NOT NULL DEFAULT 0,
      compaction_count INTEGER NOT NULL DEFAULT 0,
      turns_completed INTEGER NOT NULL DEFAULT 0,
      heartbeat_at TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (swarm_id, handle)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS p_swarm_posts (
      post_id INTEGER PRIMARY KEY AUTOINCREMENT,
      swarm_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'signal',
      mentions_json TEXT NOT NULL DEFAULT '[]',
      resolved_targets_json TEXT NOT NULL DEFAULT '[]',
      body TEXT NOT NULL,
      redacted_secrets INTEGER NOT NULL DEFAULT 0,
      taint_level TEXT NOT NULL DEFAULT 'clean',
      ticket_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS p_swarm_tickets (
      ticket_id TEXT NOT NULL,
      swarm_id TEXT NOT NULL,
      title TEXT NOT NULL,
      slice_spec TEXT NOT NULL DEFAULT '',
      owned_paths_json TEXT NOT NULL DEFAULT '[]',
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      prior_assignees_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'open',
      assignee TEXT NOT NULL DEFAULT '',
      verifier TEXT NOT NULL DEFAULT '',
      verify_status TEXT NOT NULL DEFAULT 'pending',
      verify_receipt_json TEXT NOT NULL DEFAULT '{}',
      verify_actor TEXT NOT NULL DEFAULT '',
      verify_provider TEXT NOT NULL DEFAULT '',
      worktree_path TEXT NOT NULL DEFAULT '',
      branch_name TEXT NOT NULL DEFAULT '',
      attempt_count INTEGER NOT NULL DEFAULT 0,
      salvage_context TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (swarm_id, ticket_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_p_swarm_posts_run ON p_swarm_posts(swarm_id, post_id);
    CREATE INDEX IF NOT EXISTS idx_p_swarm_tickets_run ON p_swarm_tickets(swarm_id, status, created_at);
  `);
  const nextEp = getSchemaEpoch(db);
  if (nextEp) SCHEMA_READY_EPOCH.set(db, nextEp);
}

export function swarmTablesExist(db) {
  return Boolean(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'p_swarm_runs'").get());
}

export const parseMemberRow = (r) => r && ({
  swarm_id: r.swarm_id,
  handle: r.handle,
  role: r.role,
  provider: r.provider,
  provider_family: PROVIDER_FAMILIES[r.provider] || r.provider,
  model: r.model || null,
  workspace_mode: r.workspace_mode,
  worktree_path: r.worktree_path || null,
  state: r.state,
  owned_paths: safeJsonParse(r.owned_paths_json, []),
  last_read_post_id: Number(r.last_read_post_id || 0),
  compaction_count: Number(r.compaction_count || 0),
  turns_completed: Number(r.turns_completed || 0),
  heartbeat_at: r.heartbeat_at,
  meta: safeJsonParse(r.meta_json, {}),
  updated_at: r.updated_at,
});

export const parsePostRow = (r) => r && ({
  post_id: Number(r.post_id),
  swarm_id: r.swarm_id,
  sender: r.sender,
  kind: r.kind,
  mentions: safeJsonParse(r.mentions_json, []),
  resolved_targets: safeJsonParse(r.resolved_targets_json, []),
  body: r.body,
  redacted_secrets: Number(r.redacted_secrets || 0),
  taint_level: r.taint_level,
  ticket_id: r.ticket_id || null,
  created_at: r.created_at,
});

export const parseTicketRow = (r) => r && ({
  ticket_id: r.ticket_id,
  swarm_id: r.swarm_id,
  title: r.title,
  slice_spec: r.slice_spec,
  owned_paths: safeJsonParse(r.owned_paths_json, []),
  depends_on: safeJsonParse(r.depends_on_json, []),
  prior_assignees: safeJsonParse(r.prior_assignees_json, []),
  status: r.status,
  assignee: r.assignee || null,
  verifier: r.verifier || null,
  verify_status: r.verify_status,
  verify_receipt: safeJsonParse(r.verify_receipt_json, {}),
  verify_actor: r.verify_actor || null,
  verify_provider: r.verify_provider || null,
  worktree_path: r.worktree_path || null,
  branch_name: r.branch_name || null,
  attempt_count: Number(r.attempt_count || 0),
  salvage_context: r.salvage_context || null,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

export function buildVerifyReceipt({ swarmId, ticketId, verifier, provider, verdict, summary, checksPassed, testCmd }) {
  const ts = nowIso();
  const body = {
    swarm_id: swarmId,
    ticket_id: ticketId,
    verifier,
    provider,
    verdict,
    summary: scrubInlineText(summary || '', 600),
    checks_passed: Boolean(checksPassed),
    test_cmd: scrubInlineText(testCmd || '', 200),
    verified_at: ts,
  };
  return { ...body, receipt_sha256: sha256Hex(JSON.stringify(body)) };
}

export function clampSwarmConfig(maxCompactions, stallThresholdSec) {
  return {
    maxCompactions: clampInt(maxCompactions ?? DEFAULT_MAX_COMPACTIONS, 3, 200, DEFAULT_MAX_COMPACTIONS),
    stallThresholdSec: clampInt(stallThresholdSec ?? DEFAULT_STALL_THRESHOLD_SEC, 15, 7200, DEFAULT_STALL_THRESHOLD_SEC),
  };
}

const VALID_MEMBER_ROLES = new Set(MEMBER_ROLES);
const VALID_WORKSPACE_MODES = new Set(WORKSPACE_MODES);
const VALID_STATES = new Set(MEMBER_STATES);

export function upsertMemberRow(db, swarmId, m, ts) {
  const handle = normalizeHandle(m.handle, 'member.handle', { rejectReserved: true });
  const role = VALID_MEMBER_ROLES.has(m.role) ? m.role : 'author';
  const provider = String(m.provider || 'codex').trim().toLowerCase().slice(0, 32);
  const model = scrubInlineText(m.model || '', 80);
  const wsMode = VALID_WORKSPACE_MODES.has(m.workspace_mode) ? m.workspace_mode : (role === 'author' ? 'share' : 'inherit');
  const wtPath = scrubInlineText(m.worktree_path || '', 240);
  const state = VALID_STATES.has(m.state) ? m.state : 'waiting';
  const owned = normalizePathList(m.owned_paths, { strict: false });
  const meta = sanitizeMeta(m.meta);
  db.prepare(`
    INSERT INTO p_swarm_members (
      swarm_id, handle, role, provider, model, workspace_mode, worktree_path,
      state, owned_paths_json, last_read_post_id, compaction_count, turns_completed, heartbeat_at, meta_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)
    ON CONFLICT(swarm_id, handle) DO UPDATE SET
      role = excluded.role, provider = excluded.provider, model = excluded.model,
      workspace_mode = excluded.workspace_mode, worktree_path = excluded.worktree_path,
      state = excluded.state, owned_paths_json = excluded.owned_paths_json, meta_json = excluded.meta_json, updated_at = excluded.updated_at
  `).run(swarmId, handle, role, provider, model, wsMode, wtPath, state, JSON.stringify(owned), ts, JSON.stringify(meta), ts);
  return parseMemberRow(db.prepare('SELECT * FROM p_swarm_members WHERE swarm_id = ? AND handle = ?').get(swarmId, handle));
}
