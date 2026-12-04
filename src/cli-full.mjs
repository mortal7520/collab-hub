import { parseArgs } from './cli-args.mjs';
import { DASHBOARD_PORT, ensureRuntimeDirs } from './config.mjs';
import { openHubDb, openHubDbReadOnly, openTerminalDbReadOnly } from './db.mjs';

// Load only the selected command domain. Help and package-only commands start in bin/collab-hub.mjs.
const commandGroups = [
  ['init probe agents discover doctor self-check self-heal lessons backup metrics workspaces reconcile-stale', () => import('./cli-runtime-commands.mjs')],
  ['tasks dispatch poll poll-batch cancel logs resume verify-worktree playbook recipes workflow export-batch', () => import('./cli-tasks-commands.mjs')],
  ['memory pack ast sessions cass-index doc2md beads toolkit mcp-hub skills-hub', () => import('./cli-toolkit-commands.mjs')],
  ['session tui hud glance cockpit autostart setup install-plugins', () => import('./cli-clients-commands.mjs')],
  ['room handoff consensus artifacts inbox steer handoffs trace worktree-collisions rule-parity', () => import('./cli-collaboration-commands.mjs')],
  ['budget triggers approvals webhooks merge-queue evolve', () => import('./cli-governance-commands.mjs')],
  ['usage plan graph bootstrap brief arch-health a2a-card', () => import('./cli-analysis-commands.mjs')],
  ['dogfood quality design-md vibe-spec compress', () => import('./cli-quality-commands.mjs')],
];
const loadCommandGroup = new Map(commandGroups.flatMap(([names, load]) => names.split(" ").map(name => [name, load])));

const [cmd, ...rawArgs] = process.argv.slice(2);

if (cmd === 'start' || cmd === 'dashboard' || cmd === 'serve' || cmd === 'web') {
  const portIdx = rawArgs.indexOf('--port');
  const portEq = rawArgs.find((a) => a.startsWith('--port='));
  const rawPort = portIdx >= 0 ? rawArgs[portIdx + 1] : portEq?.slice('--port='.length) ?? DASHBOARD_PORT;
  const port = Number(rawPort);
  if (!String(rawPort ?? '').trim() || !Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('Invalid --port. Expected an integer from 0 to 65535.');
    process.exit(1);
  }
  const [{ startDashboardProcess }, { createCollabHub }] = await Promise.all([
    import('./dashboard-process.mjs'), import('./dashboard.mjs'),
  ]);
  await startDashboardProcess(createCollabHub, { port, json: rawArgs.includes('--json'), cli: true });
} else {
  const RAW_RO_CMDS = new Set([
    'hud', 'tui', 'glance', 'brief', 'arch-health', 'compress', 'a2a-card', 'workspaces',
    'inbox', 'trace', 'worktree-collisions', 'rule-parity', 'handoffs',
  ]);
  const { positionals, flags } = parseArgs(rawArgs);
  const readSession = cmd === 'session' && (flags.surface === 'desktop'
    || ['providers', 'capabilities', 'list', 'get', 'status'].includes(positionals[0] || 'providers'));
  const isReadOnlyCmd = readSession || RAW_RO_CMDS.has(cmd)
    || (cmd === 'quality' && !rawArgs.includes('--record'))
    || (cmd === 'skills-hub' && rawArgs.includes('guide'));
  const useWslHttpBridge = process.platform !== 'win32' && cmd === 'steer' && !process.env.COLLAB_HUB_DB_PATH;
  let db;

  const flag = (name, fallback = null) => (flags[name] !== undefined && flags[name] !== true ? flags[name] : fallback);

  const aliases = new Map([['roster', 'probe'], ['agent', 'agents'], ['open', 'cockpit']]);
  try {
    const name = aliases.get(cmd) || cmd;
    const load = loadCommandGroup.get(name);
    if (!load) {
      throw new Error(`Unknown command "${cmd}". Run collab-hub --help for usage.`);
    }
    const { commands } = await load();
    if (typeof commands?.[name] !== 'function') {
      throw new Error(`CLI module does not provide command "${name}".`);
    }
    if (!isReadOnlyCmd) ensureRuntimeDirs();
    if (name === 'tui' || name === 'hud') db = await openTerminalDbReadOnly();
    else db = isReadOnlyCmd ? openHubDbReadOnly() : (useWslHttpBridge ? null : openHubDb());
    if (readSession && !db) db = openHubDb(':memory:');
    await commands[name]({ cmd, db, flag, flags, positionals, rawArgs });
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: String(err.message || err),
      ...(cmd === 'session' && { code: err.code, approval_id: err.approval?.approval_id, request_id: err.request_id, session: err.session }) }, null, 2));
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}
