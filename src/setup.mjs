import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootstrapWorkspace } from './bootstrap.mjs';
import { WORKSPACE_ROOT } from './config.mjs';
import { logEvent } from './db.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { isPlainObject } from './kernel/util.mjs';
import { buildMcpHubSnapshot, registerMcpServer, syncMcpToClient } from './mcp-hub.mjs';
import { registerAgent } from './registry.mjs';

const CLI_BIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'collab-hub.mjs');
const VALID_PROFILES = new Set(['micro', 'core', 'cockpit', 'full']);

function sanitizeProfile(profile) {
  const p = String(profile || 'cockpit').trim().toLowerCase();
  if (!VALID_PROFILES.has(p)) throw new Error(`Invalid MCP profile "${profile}". Use: micro | core | cockpit | full`);
  return p;
}

function assertSafeCliPath(cliPath) {
  const safePath = String(cliPath || '');
  if (/[\r\n\0]/.test(safePath)) throw new Error('Unsafe control character in cliPath');
  return safePath;
}

const buildStatusLineCommand = (cliPath = CLI_BIN_PATH) => `node ${JSON.stringify(assertSafeCliPath(cliPath))} hud --format statusline`;
const buildHookCommand = (cliPath, event, client) => `node ${JSON.stringify(assertSafeCliPath(cliPath))} hook ${event} --client ${client}`;

function readJsonWithStatus(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, data: {}, parseError: null };
  try { return { exists: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')), parseError: null }; }
  catch (err) { return { exists: true, data: {}, parseError: err.message }; }
}

function patchJsonFileWithBackup(filePath, mutateFn) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let existing = {};
  let backupPath = null;
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, 'utf8');
    existing = JSON.parse(raw.replace(/^\uFEFF/, ''));
    backupPath = `${filePath}.bak.${Date.now()}`;
    fs.writeFileSync(backupPath, raw, { encoding: 'utf8', mode: 0o600 });
  }
  mutateFn(existing);
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(existing, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return { existing, backupPath };
}

const collectDiscoverableRegs = (discovery) => [
  ...(discovery.cli_agents || []).filter((c) => c.found && !c.already_registered).map((c) => c.suggested_registration),
  ...(discovery.local_models || []).filter((m) => !m.already_registered).map((m) => m.suggested_registration),
].filter(Boolean);

function planClaudeStatusLine({ homedir = os.homedir(), cliPath = CLI_BIN_PATH } = {}) {
  const settingsPath = path.join(homedir, '.claude', 'settings.json');
  const desiredCmd = buildStatusLineCommand(cliPath);
  const { exists, data, parseError } = readJsonWithStatus(settingsPath);
  const currentCmd = data?.statusLine?.command || null;
  const alreadySynced = currentCmd === desiredCmd;
  return {
    path: settingsPath, exists, parse_error: parseError, already_synced: alreadySynced,
    current_command: currentCmd, proposed_command: desiredCmd, will_write: !parseError && !alreadySynced,
  };
}

function planLifecycleHooks({ homedir = os.homedir(), cliPath = CLI_BIN_PATH } = {}) {
  const claudePath = path.join(homedir, '.claude', 'settings.json');
  const cStart = buildHookCommand(cliPath, 'session-start', 'claude');
  const cStop = buildHookCommand(cliPath, 'stop', 'claude');
  const cFile = readJsonWithStatus(claudePath);
  const hasClaude = (groups, cmd) => Array.isArray(groups) && groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => h?.command === cmd));
  const cSynced = cFile.exists && !cFile.parseError && hasClaude(cFile.data?.hooks?.SessionStart, cStart) && hasClaude(cFile.data?.hooks?.Stop, cStop);

  const agyDir = path.join(homedir, '.gemini', 'config', 'plugins', 'collab-hub-default');
  const agyPath = path.join(agyDir, 'hooks.json');
  const aStart = buildHookCommand(cliPath, 'session-start', 'antigravity');
  const aPost = buildHookCommand(cliPath, 'post-tool', 'antigravity');
  const aStop = buildHookCommand(cliPath, 'stop', 'antigravity');
  const agyExists = fs.existsSync(agyDir);
  const aFile = agyExists ? readJsonWithStatus(agyPath) : { exists: false, data: {}, parseError: null };
  const mod = aFile.data?.['collab-hub-session'];
  const aSynced = agyExists && aFile.exists && !aFile.parseError
    && Boolean(Array.isArray(mod?.SessionStart) && mod.SessionStart.some((h) => h?.command === aStart)
      && Array.isArray(mod?.Stop) && mod.Stop.some((h) => h?.command === aStop));

  return {
    claude: { path: claudePath, exists: cFile.exists, parse_error: cFile.parseError, already_synced: cSynced, session_start_command: cStart, stop_command: cStop, will_write: !cFile.parseError && !cSynced },
    antigravity: {
      path: agyPath, plugin_exists: agyExists, parse_error: aFile.parseError, already_synced: aSynced,
      session_start_command: aStart, post_tool_command: aPost, stop_command: aStop, will_write: agyExists && !aFile.parseError && !aSynced,
    },
  };
}

export async function planSetup(db, {
  projectDir = WORKSPACE_ROOT, profile = 'cockpit', clients = null, installClaudeStatusLine = true,
  installHooks = true, registerLocalClis = true, clientSpecs = null, homedir = os.homedir(),
  cliPath = CLI_BIN_PATH, discoveryDeps = {},
} = {}) {
  const safeProfile = sanitizeProfile(profile);
  const discovery = await discoverLocalAgents(db, discoveryDeps);
  const mcpSnap = buildMcpHubSnapshot(db, { clientSpecs });
  const reqSet = Array.isArray(clients) ? new Set(clients.map(String)) : null;
  const targetClients = (reqSet ? mcpSnap.clients.filter((c) => reqSet.has(c.id)) : mcpSnap.clients.filter((c) => c.exists)).map((c) => c.id);
  const clisToRegister = registerLocalClis ? collectDiscoverableRegs(discovery) : [];
  const isEphemeralNpx = /[\\/]_npx[\\/]/i.test(String(cliPath || ''));

  return {
    ok: true, dry_run: true, platform: process.platform, project_dir: projectDir, profile: safeProfile,
    ...(isEphemeralNpx ? { ephemeral_npx_warning: 'Running from ephemeral npm _npx cache; install globally (`npm install -g collab-hub`) or clone the repository before persisting MCP/statusLine paths.' } : {}),
    mcp_server_entry: { id: 'collab-hub', transport: 'stdio', command: process.execPath, args: [cliPath, 'mcp', '--profile', safeProfile] },
    detected_clients: mcpSnap.clients.map((c) => ({ id: c.id, name: c.name, exists: c.exists, server_count: c.servers_count ?? 0, will_sync: targetClients.includes(c.id) })),
    target_clients: targetClients,
    claude_statusline: installClaudeStatusLine ? planClaudeStatusLine({ homedir, cliPath }) : null,
    lifecycle_hooks: installHooks ? planLifecycleHooks({ homedir, cliPath }) : null,
    discoverable_agents: clisToRegister.map((r) => ({ agent_id: r.agent_id, name: r.name, driver: r.driver })),
    discovery_summary: discovery.summary,
    hint: 'Pass confirmed=true (or CLI --confirm) to register CollabHub into selected AI clients with automatic .bak backups.',
  };
}

function upsertClaudeHookGroup(groups, cmd, timeoutSec = 5) {
  const clean = (Array.isArray(groups) ? groups : []).filter((g) => !(
    Array.isArray(g?.hooks) && g.hooks.some((h) => typeof h?.command === 'string' && h.command.includes('collab-hub') && h.command.includes(' hook '))
  ));
  clean.push({ hooks: [{ type: 'command', command: cmd, timeout: timeoutSec }] });
  return clean;
}

export async function applySetup(db, opts = {}) {
  const {
    projectDir = WORKSPACE_ROOT, installClaudeStatusLine = true, installHooks = true,
    hydrateWorkspace = false, registerLocalClis = true, confirmed = false,
    clientSpecs = null, cliPath = CLI_BIN_PATH, discoveryDeps = {},
  } = opts;
  if (confirmed !== undefined && typeof confirmed !== 'boolean') throw new Error('confirmed must be a strict boolean');
  const plan = await planSetup(db, opts);
  if (confirmed !== true) return plan;

  const safeProfile = plan.profile;
  registerMcpServer(db, {
    id: 'collab-hub', name: 'collab-hub', transport: 'stdio', command: process.execPath,
    args: [cliPath, 'mcp', '--profile', safeProfile], tags: ['collab-hub', 'local-first'], group_name: 'core',
  }, { source: 'setup' });

  const clientSyncResults = plan.target_clients.map((clientId) => {
    try {
      const res = syncMcpToClient(db, { clientId, serverIds: ['collab-hub'], confirmed: true, clientSpecs });
      return { client_id: clientId, ok: true, backup_created: res.backup_created, backup_basename: res.backup_basename || null, target_basename: res.target_basename || null };
    } catch (err) {
      return { client_id: clientId, ok: false, error: String(err.message || err) };
    }
  });

  let statusLineResult = null;
  let claudeHookResult = null;
  const wantStatusLine = Boolean(installClaudeStatusLine && plan.claude_statusline && !plan.claude_statusline.parse_error && plan.claude_statusline.will_write);
  const wantClaudeHooks = Boolean(installHooks && plan.lifecycle_hooks?.claude && !plan.lifecycle_hooks.claude.parse_error && plan.lifecycle_hooks.claude.will_write);
  if (wantStatusLine || wantClaudeHooks) {
    const slPath = plan.claude_statusline?.path || plan.lifecycle_hooks.claude.path;
    const { existing, backupPath } = patchJsonFileWithBackup(slPath, (obj) => {
      if (wantStatusLine) obj.statusLine = { type: 'command', command: plan.claude_statusline.proposed_command };
      if (wantClaudeHooks) {
        const prev = isPlainObject(obj.hooks) ? obj.hooks : {};
        obj.hooks = {
          ...prev,
          SessionStart: upsertClaudeHookGroup(prev.SessionStart, plan.lifecycle_hooks.claude.session_start_command, 5),
          Stop: upsertClaudeHookGroup(prev.Stop, plan.lifecycle_hooks.claude.stop_command, 5),
        };
      }
    });
    if (wantStatusLine) statusLineResult = { ok: true, path: slPath, backup_path: backupPath, command: existing.statusLine.command };
    if (wantClaudeHooks) claudeHookResult = { ok: true, path: slPath, backup_path: backupPath };
  }

  let agyHookResult = null;
  const agyPlan = plan.lifecycle_hooks?.antigravity;
  if (installHooks && agyPlan?.will_write) {
    const { backupPath } = patchJsonFileWithBackup(agyPlan.path, (obj) => {
      obj['collab-hub-session'] = {
        SessionStart: [{ type: 'command', command: agyPlan.session_start_command, timeout: 5 }],
        PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: agyPlan.post_tool_command, timeout: 5 }] }],
        Stop: [{ type: 'command', command: agyPlan.stop_command, timeout: 5 }],
      };
    });
    agyHookResult = { ok: true, path: agyPlan.path, backup_path: backupPath };
  }

  const registeredAgents = [];
  if (registerLocalClis) {
    for (const reg of collectDiscoverableRegs(await discoverLocalAgents(db, discoveryDeps))) {
      try { const saved = registerAgent(db, reg); registeredAgents.push({ id: saved.id, driver: saved.driver }); }
      catch { /* skip conflicting ID */ }
    }
  }

  const bootstrapResult = hydrateWorkspace ? bootstrapWorkspace(db, { workspaceRoot: projectDir }) : null;
  logEvent(db, {
    eventType: 'setup.applied', actor: 'collab-hub',
    payload: {
      profile: safeProfile, clients_synced: clientSyncResults.filter((r) => r.ok).map((r) => r.client_id),
      registered_agents: registeredAgents.map((a) => a.id), statusline_updated: Boolean(statusLineResult?.ok),
      hooks_updated: Boolean(claudeHookResult?.ok || agyHookResult?.ok), hydrated: Boolean(bootstrapResult),
    },
  });

  return {
    ok: true, dry_run: false, profile: safeProfile, client_syncs: clientSyncResults,
    claude_statusline: statusLineResult || { skipped: true, reason: plan.claude_statusline?.already_synced ? 'already_synced' : 'disabled_or_unwritable' },
    lifecycle_hooks: {
      claude: claudeHookResult || { skipped: true, reason: plan.lifecycle_hooks?.claude?.already_synced ? 'already_synced' : 'disabled_or_unwritable' },
      antigravity: agyHookResult || { skipped: true, reason: agyPlan?.already_synced ? 'already_synced' : 'plugin_not_present_or_disabled' },
    },
    registered_agents: registeredAgents,
    ...(bootstrapResult ? { bootstrap: bootstrapResult } : {}),
  };
}
