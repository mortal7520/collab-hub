import { ensureRuntimeDirs } from './config.mjs';
import { clearMemberCooldown, getMemberStatuses, openHubDb, setMemberCooldown } from './db.mjs';
import { probeAllMembers } from './prober.mjs';

ensureRuntimeDirs();
const db = openHubDb();
const [cmd, ...rest] = process.argv.slice(2);
const handlers = {
  probe: () => probeAllMembers(db),
  status: () => ({ members: getMemberStatuses(db) }),
  'cooldown-set': () => setMemberCooldown(db, rest[0], Number(rest[1] ?? '1800'), rest.slice(2).join(' ') || 'Manual cooldown'),
  'cooldown-clear': () => clearMemberCooldown(db, rest[0]),
};
if (Object.hasOwn(handlers, cmd)) console.log(JSON.stringify(await handlers[cmd](), null, 2));
else console.log('Usage: node src/cli.mjs <probe|status|cooldown-set|cooldown-clear>');
