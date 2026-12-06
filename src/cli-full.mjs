import { getFlag, parseArgs } from './cli-args.mjs';
import { DASHBOARD_PORT, ensureRuntimeDirs } from './config.mjs';
import { openHubDb, openHubDbReadOnly, openTerminalDbReadOnly } from './db.mjs';

const COMMAND_GROUPS = [
  ['tasks dispatch poll poll-batch cancel logs resume verify-worktree playbook recipes workflow export-batch', () => import('./cli-tasks-commands.mjs')],
  ['init probe agents discover doctor self-check self-heal lessons backup metrics workspaces reconcile-stale memory pack ast sessions cass-index doc2md beads toolkit mcp-hub skills-hub budget triggers approvals webhooks merge-queue evolve usage plan graph bootstrap brief arch-health a2a-card dogfood quality design-md vibe-spec compress', () => import('./cli-runtime-commands.mjs')],
  ['room handoff consensus artifacts inbox steer handoffs trace worktree-collisions rule-parity session tui hud glance cockpit autostart setup install-plugins', () => import('./cli-collaboration-commands.mjs')],
];
const loadCommandGroup = new Map(COMMAND_GROUPS.flatMap(([names, load]) => names.split(' ').map((n) => [n, load])));
const ALIASES = new Map([['roster', 'probe'], ['agent', 'agents'], ['open', 'cockpit']]);
const RAW_RO_CMDS = new Set(['hud', 'tui', 'glance', 'brief', 'arch-health', 'compress', 'a2a-card', 'workspaces', 'inbox', 'trace', 'worktree-collisions', 'rule-parity', 'handoffs']);
const TOON_CMDS = new Set(['usage', 'plan', 'brief', 'arch-health', 'dogfood', 'quality']);

const [cmd, ...rawArgs] = process.argv.slice(2);

if (['start', 'dashboard', 'serve', 'web'].includes(cmd)) {
  const portIdx = rawArgs.indexOf('--port');
  const rawPort = portIdx >= 0 ? rawArgs[portIdx + 1] : getFlag(rawArgs, '--port', DASHBOARD_PORT);
  const port = Number(rawPort);
  if (!String(rawPort ?? '').trim() || !Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('Invalid --port. Expected an integer from 0 to 65535.');
    process.exit(1);
  }
  const [{ startDashboardProcess }, { createCollabHub }] = await Promise.all([import('./dashboard-process.mjs'), import('./dashboard.mjs')]);
  await startDashboardProcess(createCollabHub, { port, json: rawArgs.includes('--json'), cli: true });
} else {
  const { positionals, flags } = parseArgs(rawArgs);
  const flag = (name, fallback = null) => (flags[name] !== undefined && flags[name] !== true ? flags[name] : fallback);
  const readSession = cmd === 'session' && (flags.surface === 'desktop'
    || ['providers', 'capabilities', 'list', 'get', 'status', 'returns'].includes(positionals[0] || 'providers'));
  const isReadOnlyCmd = readSession || RAW_RO_CMDS.has(cmd)
    || (cmd === 'quality' && !rawArgs.includes('--record'))
    || (cmd === 'skills-hub' && rawArgs.includes('guide'));
  const useWslHttpBridge = process.platform !== 'win32' && cmd === 'steer' && !process.env.COLLAB_HUB_DB_PATH;
  let db;
  try {
    const name = ALIASES.get(cmd) || cmd;
    const load = loadCommandGroup.get(name);
    if (!load) throw new Error(`Unknown command "${cmd}". Run collab-hub --help for usage.`);
    const { commands } = await load();
    if (typeof commands?.[name] !== 'function') throw new Error(`CLI module does not provide command "${name}".`);
    if (!isReadOnlyCmd) ensureRuntimeDirs();
    db = (name === 'tui' || name === 'hud') ? await openTerminalDbReadOnly() : (isReadOnlyCmd ? openHubDbReadOnly() : (useWslHttpBridge ? null : openHubDb()));
    if (readSession && !db) db = openHubDb(':memory:');
    const out = await commands[name]({ cmd, db, flag, flags, positionals, rawArgs });
    if (out !== undefined) {
      console.log(TOON_CMDS.has(name) && flag('format') === 'toon' ? (await import('./toon.mjs')).encodeToon(out) : JSON.stringify(out, null, 2));
    }
  } catch (err) {
    console.error(JSON.stringify({
      ok: false, error: String(err.message || err),
      ...(cmd === 'session' && { code: err.code, approval_id: err.approval?.approval_id, request_id: err.request_id, session: err.session, retry_at: err.retry_at, channel: err.channel }),
    }, null, 2));
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}
