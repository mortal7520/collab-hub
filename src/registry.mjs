import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_MEMBER_SEEDS, VALID_DRIVERS, VALID_ROLES, assertValidAgentId } from './config.mjs';
import { emitAuditEvent } from './event-bus.mjs';
import { clampInt, isPlainObject, makeError, nowIso, safeJsonParse } from './kernel/util.mjs';

const execFileAsync = promisify(execFile);

export function ensureAgentsTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS agents (
    agent_id TEXT PRIMARY KEY, name TEXT NOT NULL, driver TEXT NOT NULL, default_channel TEXT NOT NULL,
    roles_json TEXT NOT NULL, capabilities_json TEXT NOT NULL, config_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1, builtin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );`);
  const now = nowIso();
  const seedAgent = db.prepare(`INSERT OR IGNORE INTO agents (agent_id, name, driver, default_channel, roles_json, capabilities_json, config_json, enabled, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '{}', 1, 1, ?, ?)`);
  const seedStatus = db.prepare(`INSERT OR IGNORE INTO member_status (member, channel, state, sessions_json, detail, checked_at) VALUES (?, ?, 'unknown', '[]', 'Not probed yet', ?)`);
  for (const m of Object.values(DEFAULT_MEMBER_SEEDS)) {
    seedAgent.run(m.id, m.name, m.driver, m.defaultChannel, JSON.stringify(m.roles), JSON.stringify(m.capabilities), now, now);
    seedStatus.run(m.id, m.defaultChannel, now);
  }
}

const parseAgentRow = (row) => (row ? {
  id: row.agent_id, name: row.name, driver: row.driver, defaultChannel: row.default_channel,
  roles: safeJsonParse(row.roles_json, []), capabilities: safeJsonParse(row.capabilities_json, []),
  config: safeJsonParse(row.config_json, {}), enabled: Boolean(row.enabled), builtin: Boolean(row.builtin),
  created_at: row.created_at, updated_at: row.updated_at,
} : null);

export function listAgents(db, { includeDisabled = false } = {}) {
  const sql = includeDisabled
    ? 'SELECT * FROM agents ORDER BY builtin DESC, agent_id ASC'
    : 'SELECT * FROM agents WHERE enabled = 1 ORDER BY builtin DESC, agent_id ASC';
  return db.prepare(sql).all().map(parseAgentRow);
}

export function getAgent(db, agentId) {
  return parseAgentRow(db.prepare('SELECT * FROM agents WHERE agent_id = ?').get(assertValidAgentId(agentId)));
}

const PROVIDER_HOST_BINDINGS = {
  OPENAI_API_KEY: ['api.openai.com'], ANTHROPIC_API_KEY: ['api.anthropic.com'],
  DEEPSEEK_API_KEY: ['api.deepseek.com'], OPENROUTER_API_KEY: ['openrouter.ai'],
  GROQ_API_KEY: ['api.groq.com'], GEMINI_API_KEY: ['generativelanguage.googleapis.com'],
  GOOGLE_API_KEY: ['generativelanguage.googleapis.com'], XAI_API_KEY: ['api.x.ai'], MISTRAL_API_KEY: ['api.mistral.ai'],
};

function parseAllowedHttpHosts() {
  const raw = String(process.env.COLLAB_HUB_ALLOWED_HTTP_HOSTS || '').trim();
  return raw ? new Set(raw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)) : null;
}

export function validateDriverConfig(driver, config) {
  if (!isPlainObject(config)) throw new Error('config must be a JSON object');
  if (driver === 'generic-cli') {
    if (typeof config.command !== 'string' || !config.command.trim()) throw new Error('generic-cli driver requires config.command (executable name or absolute path)');
    if (/[;&|`$<>]/.test(config.command)) throw new Error('config.command must be an executable path/name without shell metacharacters');
    if (config.args !== undefined && (!Array.isArray(config.args) || config.args.some((a) => typeof a !== 'string'))) {
      throw new Error('generic-cli config.args must be an array of strings (supports {{prompt}} and {{cwd}} placeholders)');
    }
    const envAllow = Array.isArray(config.env_allow)
      ? config.env_allow.filter((k) => typeof k === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !/^(NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH)$/i.test(k))
      : [];
    return {
      command: config.command.trim(), args: config.args || [],
      prompt_mode: config.prompt_mode === 'stdin' ? 'stdin' : 'arg',
      timeout_s: clampInt(config.timeout_s, 10, 600, 120), env_allow: envAllow,
    };
  }
  if (driver === 'openai-http') {
    if (typeof config.base_url !== 'string' || !/^https?:\/\/.+/.test(config.base_url.trim())) throw new Error('openai-http driver requires valid http(s) config.base_url');
    let parsedUrl;
    try { parsedUrl = new URL(config.base_url.trim()); } catch { throw new Error('openai-http driver requires a parseable config.base_url'); }
    const hostLower = parsedUrl.hostname.toLowerCase();
    const isLoopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostLower);
    if (parsedUrl.protocol !== 'https:' && !isLoopback) {
      throw new Error('Security rule: remote openai-http config.base_url must use https:// (plain http:// is allowed only for loopback hosts).');
    }
    if (typeof config.model !== 'string' || !config.model.trim()) throw new Error('openai-http driver requires config.model');
    if (config.api_key) throw new Error('Security rule: never store plaintext api_key in hub.db! Pass config.api_key_env (an environment variable name) instead.');
    const keyEnv = typeof config.api_key_env === 'string' && config.api_key_env.trim() ? config.api_key_env.trim() : null;
    if (keyEnv && !/^[A-Z][A-Z0-9_]*_(API_KEY|KEY|TOKEN)$/.test(keyEnv)) {
      throw new Error('Security rule: config.api_key_env must match *_API_KEY, *_KEY, or *_TOKEN to prevent arbitrary environment exfiltration.');
    }
    if (!isLoopback) {
      const allowedHosts = parseAllowedHttpHosts();
      if (allowedHosts && !allowedHosts.has(hostLower)) throw new Error(`Security rule: remote host "${hostLower}" is not in COLLAB_HUB_ALLOWED_HTTP_HOSTS.`);
      const boundHosts = keyEnv ? PROVIDER_HOST_BINDINGS[keyEnv] : null;
      if (boundHosts && !boundHosts.includes(hostLower) && !(allowedHosts && allowedHosts.has(hostLower))) {
        throw new Error(`Security rule: credential ${keyEnv} is bound to ${boundHosts.join(', ')} and cannot be sent to "${hostLower}".`);
      }
    }
    return {
      base_url: config.base_url.trim().replace(/\/+$/, ''), model: config.model.trim(), api_key_env: keyEnv,
      system_prompt: typeof config.system_prompt === 'string' ? config.system_prompt.slice(0, 4000) : '',
      max_tokens: clampInt(config.max_tokens, 128, 32768, 4096), timeout_s: clampInt(config.timeout_s, 10, 300, 90),
    };
  }
  return config;
}

export function registerAgent(db, {
  agentId, name, driver, roles = ['researcher', 'reviewer'], capabilities = [], config = {}, enabled = true,
}) {
  const safeId = assertValidAgentId(agentId);
  if (!name || !String(name).trim()) throw new Error('name is required');
  const existing = db.prepare('SELECT * FROM agents WHERE agent_id = ?').get(safeId);
  const customDrivers = new Set(['generic-cli', 'openai-http', 'desktop-native']);
  if (existing?.builtin) {
    if (driver && driver !== existing.driver) throw new Error(`Cannot change driver of built-in agent "${safeId}" (remains "${existing.driver}")`);
    driver = existing.driver;
  } else if (!customDrivers.has(driver)) {
    throw new Error(`Custom agents must use one of: ${[...customDrivers].join(', ')} (got "${driver}")`);
  }
  if (!VALID_DRIVERS.has(driver)) throw new Error(`Unsupported driver "${driver}". Allowed: ${[...VALID_DRIVERS].join(', ')}`);
  const cleanRoles = (Array.isArray(roles) ? roles : []).filter((r) => VALID_ROLES.has(r));
  if (cleanRoles.length === 0) throw new Error('At least one valid role is required');
  const cleanCaps = [...new Set([
    ...(Array.isArray(capabilities) ? capabilities.map((c) => String(c).trim()).filter(Boolean) : []),
    (driver === 'generic-cli' || driver === 'openai-http') ? 'background_auto' : null,
    driver === 'desktop-native' ? 'desktop_native' : null,
  ].filter(Boolean))];
  const cleanConfig = validateDriverConfig(driver, config);
  const now = nowIso();
  const defaultChannel = existing?.builtin ? existing.default_channel : driver;

  db.prepare(`
    INSERT INTO agents (agent_id, name, driver, default_channel, roles_json, capabilities_json, config_json, enabled, builtin, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET name=excluded.name, driver=excluded.driver, default_channel=excluded.default_channel,
      roles_json=excluded.roles_json, capabilities_json=excluded.capabilities_json, config_json=excluded.config_json,
      enabled=excluded.enabled, updated_at=excluded.updated_at
  `).run(safeId, String(name).trim(), driver, defaultChannel, JSON.stringify(cleanRoles), JSON.stringify(cleanCaps), JSON.stringify(cleanConfig), enabled ? 1 : 0, existing?.builtin ?? 0, existing?.created_at ?? now, now);

  db.prepare(`
    INSERT INTO member_status (member, channel, state, sessions_json, detail, checked_at) VALUES (?, ?, 'idle', '[]', ?, ?)
    ON CONFLICT(member) DO UPDATE SET channel=excluded.channel, detail=excluded.detail, checked_at=excluded.checked_at
  `).run(safeId, defaultChannel, `Registered (${driver})`, now);

  emitAuditEvent(db, { eventType: 'agent.registered', actor: safeId, payload: { driver, roles: cleanRoles } });
  return getAgent(db, safeId);
}

export function removeAgent(db, agentId) {
  const safeId = assertValidAgentId(agentId);
  const existing = getAgent(db, safeId);
  if (!existing) throw new Error(`Agent not found: ${safeId}`);
  if (existing.builtin) {
    db.prepare('UPDATE agents SET enabled = 0, updated_at = ? WHERE agent_id = ?').run(nowIso(), safeId);
    emitAuditEvent(db, { eventType: 'agent.disabled', actor: safeId });
    return { agent_id: safeId, removed: false, disabled: true };
  }
  db.prepare('DELETE FROM agents WHERE agent_id = ?').run(safeId);
  db.prepare('DELETE FROM member_status WHERE member = ?').run(safeId);
  emitAuditEvent(db, { eventType: 'agent.removed', actor: safeId });
  return { agent_id: safeId, removed: true };
}

const CMD_SHIM_META_RE = /[\r\n\0&|<>^%!]/;

export function resolveSpawnCommand(command, args = []) {
  const cmdStr = String(command || '').trim();
  const argList = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmdStr)) {
    if (CMD_SHIM_META_RE.test(cmdStr)) throw makeError('UNSAFE_CMD_SHIM_PATH', `UNSAFE_CMD_SHIM_PATH: command path contains unsafe shell characters (${cmdStr})`);
    for (const a of argList) {
      if (CMD_SHIM_META_RE.test(a)) throw makeError('UNSAFE_CMD_SHIM_ARGUMENT', 'UNSAFE_CMD_SHIM_ARGUMENT: Windows .cmd/.bat shim arguments may not contain shell metacharacters; pass dynamic prompts via prompt_mode="stdin"');
    }
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', cmdStr, ...argList] };
  }
  return { command: cmdStr, args: argList };
}

export async function probeCustomAgent(agent, { timeoutMs = 5000, probeArgs = ['--version'] } = {}) {
  const res = (channel, state, detail) => ({ member: agent.id, channel, state, detail });
  if (agent.driver === 'generic-cli') {
    const cmd = agent.config?.command;
    if (!cmd) return res('generic-cli', 'offline', 'Missing command');
    const childEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
    for (const key of (agent.config?.env_allow || [])) if (process.env[key] !== undefined) childEnv[key] = process.env[key];
    try {
      const spec = resolveSpawnCommand(cmd, probeArgs);
      await execFileAsync(spec.command, spec.args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: childEnv });
      return res('generic-cli', 'online', `CLI executable ready (${cmd})`);
    } catch (err) {
      if (err.code === 'ENOENT') return res('generic-cli', 'offline', `Executable not found: ${cmd}`);
      if (err.killed || err.signal) return res('generic-cli', 'offline', `CLI probe timed out (${cmd})`);
      if (typeof err.code === 'number') return res('generic-cli', 'idle', `CLI present, exit ${err.code} (${cmd})`);
      return res('generic-cli', 'offline', `CLI probe failed (${err.code || err.message})`);
    }
  }
  if (agent.driver === 'openai-http') {
    let safeCfg;
    try { safeCfg = validateDriverConfig('openai-http', agent.config || {}); }
    catch (err) { return res('openai-http', 'offline', `Blocked by HTTP security policy: ${err.message}`); }
    const headers = safeCfg.api_key_env && process.env[safeCfg.api_key_env] ? { Authorization: `Bearer ${process.env[safeCfg.api_key_env]}` } : {};
    try {
      const r = await fetch(`${safeCfg.base_url}/models`, { headers, signal: AbortSignal.timeout(4000) });
      return r.ok
        ? res('openai-http', 'online', `HTTP endpoint ready (${safeCfg.model} @ ${safeCfg.base_url})`)
        : res('openai-http', 'idle', `Endpoint HTTP ${r.status} (${safeCfg.model})`);
    } catch (err) { return res('openai-http', 'offline', `Endpoint unreachable: ${err.message}`); }
  }
  return null;
}
