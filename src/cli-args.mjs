const BOOLEAN_FLAGS = new Set([
  'force', 'confirm', 'strict', 'json', 'demo', 'pin', 'dock', 'dry-run',
  'full', 'active', 'no-record', 'ephemeral', 'check-login', 'help', 'version', 'watch', 'split',
  'fallback', 'graph-context', 'no-memory', 'backup', 'no-lessons', 'disable',
  'no-pointers', 'no-git', 'no-overwrite', 'save', 'dispatch', 'poll',
  'auto-synthesize', 'no-hud', 'no-hooks', 'bootstrap', 'no-clis', 'autostart',
  'no-start', 'no-launch', 'audit', 'no-scan', 'traces', 'bg', 'squad',
  'work-order', 'beads', 'no-enqueue', 'allow-approved', 'arch-health',
  'record', 'write', 'overwrite', 'stdin', 'provider-stopped', 'retry-before-send', 'context-stdin',
]);

export function parseArgs(argv) {
  const positionals = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--') && token.length > 2) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        flags[key] = token.slice(eqIdx + 1);
        continue;
      }
      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}
