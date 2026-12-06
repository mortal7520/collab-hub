#!/usr/bin/env node
import moduleApi from 'node:module';

const [cmd, ...rawArgs] = process.argv.slice(2);

// Resolve help before any command can start services, open the ledger or change fleet state.
const optionEnd = rawArgs.indexOf('--');
const options = optionEnd < 0 ? rawArgs : rawArgs.slice(0, optionEnd);
const shortHelp = options.includes('-h') && (await import('../src/cli-args.mjs')).parseArgs(options).positionals.includes('-h');
if (cmd === 'env' && (options.includes('--help') || shortHelp)) {
  process.exit(await (await import('../src/task-env.mjs')).taskEnvCli(['help']));
}
if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help' || options.includes('--help') || shortHelp) {
  (await import('../src/cli-fast-commands.mjs')).printFastHelp();
  process.exit(0);
}

if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
  console.log((await import('../src/cli-fast-commands.mjs')).readPkgVersion());
  process.exit(0);
}

if (cmd === 'hud' && !rawArgs.some((arg) => ['--fresh', '--json', '--watch'].includes(arg))) {
  const formatIndex = rawArgs.indexOf('--format');
  const format = (formatIndex >= 0 ? rawArgs[formatIndex + 1] : undefined)
    ?? rawArgs.find((arg) => arg.startsWith('--format='))?.slice('--format='.length)
    ?? 'statusline';
  if (format === 'statusline') {
    const line = (await import('../src/cli-fast-commands.mjs')).readFastStatusline();
    if (line) {
      process.stdout.write(line);
      process.exit(0);
    }
  }
}

moduleApi.enableCompileCache();
if (['mcp', 'hook', 'env', 'module', 'modules', 'swarm', 'acp', 'benchmark-v6',
  'govern', 'fleet', 'war-room', 'routines', 'microapps', 'arena'].includes(cmd)) {
  await (await import('../src/cli-fast-commands.mjs')).runFastCommand(cmd, rawArgs);
} else {
  await import('../src/cli-full.mjs');
}
