const BOOLEAN_FLAGS = new Set([
  'force', 'confirm', 'strict', 'json', 'demo', 'pin', 'dock', 'dry-run', 'full', 'active', 'no-record',
  'ephemeral', 'check-login', 'help', 'version', 'watch', 'split', 'fallback', 'graph-context', 'no-memory',
  'backup', 'no-lessons', 'disable', 'no-pointers', 'no-git', 'no-overwrite', 'save', 'dispatch', 'poll',
  'auto-synthesize', 'no-hud', 'no-hooks', 'bootstrap', 'no-clis', 'autostart', 'no-start', 'no-launch',
  'audit', 'no-scan', 'traces', 'bg', 'squad', 'work-order', 'beads', 'no-enqueue', 'allow-approved',
  'arch-health', 'record', 'write', 'overwrite', 'stdin', 'provider-stopped', 'retry-before-send', 'context-stdin',
]);

export function parseArgs(argv) {
  const positionals = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') { positionals.push(...argv.slice(i + 1)); break; }
    if (token.startsWith('--') && token.length > 2) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) { flags[key] = next; i += 1; }
        else flags[key] = true;
      }
    } else positionals.push(token);
  }
  return { positionals, flags };
}

export function getFlag(args, name, fallback = null) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  const hit = args.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : fallback;
}

export const splitCsv = (val) => (val ? String(val).split(',').map((s) => s.trim()).filter(Boolean) : []);

export function runSub(group, sub, handlers) {
  if (!Object.hasOwn(handlers, sub)) throw new Error(`Unknown ${group} subcommand "${sub}". Use: ${Object.keys(handlers).join(' | ')}`);
  return handlers[sub]();
}
