#!/usr/bin/env node
import { makeError, ensureRuntimeDirs, PKG_VERSION, resolveRuntimeConfig } from '../core/config.mjs';

const BOOL_FLAGS = new Set([
  'execute', 'working', 'remove', 'check', 'verify', 'cancel', 'dry-run', 'compress',
  'handoff', 'background', 'fact-lock', 'delete-branch', 'no-worktree', 'worktree', 'allow-failover', 'poll-remote', 'execute-review',
]);
const NONZERO_WORKER_STATUSES = new Set(['failed', 'needs_human', 'ci_failed', 'cancelled']);

function isCheckedWorkerTask(task, db, checkedIds) {
  const member = task?.member;
  if (!member) return false;
  if (member === 'agy' || member === 'muse') return true;
  if (!db) return false;
  if (!checkedIds.set) {
    const rows = db.prepare("SELECT id FROM agents WHERE driver IN ('agy-acp','muse-tailnet')").all();
    checkedIds.set = new Set(rows.map((r) => r.id));
  }
  return checkedIds.set.has(member);
}

function hasUnsuccessfulCheckedWorkerResult(cmd, flags, result, db = null) {
  if (!result || typeof result !== 'object') return false;
  if (cmd !== 'resume' && !(cmd === 'run' && flags?.execute)) return false;
  const workers = Array.isArray(result.tasks) ? result.tasks : [result.task];
  const checkedIds = { set: null };
  return workers.some((t) => NONZERO_WORKER_STATUSES.has(t?.status) && isCheckedWorkerTask(t, db, checkedIds));
}

function parseOption(token, next, cmd) {
  const eq = token.indexOf('=');
  if (eq > 0) return {key: token.slice(2,eq), value: token.slice(eq+1), consumed: 1};
  const key = token.slice(2);
  const takesValue = !BOOL_FLAGS.has(key) || (key === 'verify' && cmd !== 'tools');
  if (takesValue && next && !next.startsWith('--')) return {key, value:next, consumed:2};
  return {key, value:true, consumed:1};
}

function validateMergeArgs(flags, pos, repeated, passthrough) {
  if (repeated || passthrough.length || pos.length > 2) throw Error('Ambiguous merge target');
  if (!Object.hasOwn(flags,'dry-run')) return;
  const keys = ['repo','base','branch','from','to'];
  if (flags['dry-run'] !== true || pos.length !== 1 || Object.keys(flags).length !== keys.length + 1 ||
      keys.some(k => typeof flags[k] !== 'string' || !flags[k].trim())) {
    throw makeError('INVALID_MERGE_PREVIEW', 'Use merge --repo ROOT --base BASE --branch SOURCE --from BASE_SHA --to HEAD_SHA --dry-run');
  }
}

function parseArgs(argv) {
  const pos = [];
  const flags = Object.create(null);
  let repeated = false;
  let passthrough = [];
  for (let i = 0; i < argv.length;) {
    const token = argv[i];
    if (token === '--') { passthrough = argv.slice(i + 1); break; }
    if (!token.startsWith('--')) { pos.push(token); i++; continue; }
    const { key, value, consumed } = parseOption(token, argv[i+1], pos[0]);
    if (Object.hasOwn(flags, key)) repeated = true;
    flags[key] = value;
    i += consumed;
  }
  const [cmd, sub] = pos;
  if (cmd === 'merge') validateMergeArgs(flags, pos, repeated, passthrough);
  if (cmd === 'collect' && (repeated || pos.length !== 2 || passthrough.length)) {
    throw makeError('INVALID_GOAL', 'Collect takes one goal and one value per option.');
  }
  return { cmd: cmd || 'help', sub: sub || '', pos, flags, passthrough };
}

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function readStdinBounded(idleMs = 180, maxMs = 450) {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      process.stdin.pause();
      resolve(data);
    };
    const idleTimer = setTimeout(() => { if (!data.length) finish(); }, idleMs);
    const hardTimer = setTimeout(finish, maxMs);
    idleTimer.unref();
    hardTimer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; if (data.length > 262144) finish(); });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

async function commandDatabase(cmd, flags, file, openDb) {
  if (cmd === 'merge' && flags['dry-run']) return (await import('./merge.mjs')).mergePreviewDb(file);
  return openDb(file);
}

async function runFastCommand(cmd, sub, pos, flags, passthrough, cfg) {
  if (cmd === 'hook') {
    const { runHostHook } = await import('../surface/hooks.mjs');
    const evKey = String(sub || 'session-start').trim().toLowerCase().replace(/[\s_-]+/g, '');
    const needsStdin = ['sessionstart', 'promptroute', 'userpromptsubmit', 'beforeagent', 'preinvocation'].includes(evKey);
    const stdinText = needsStdin ? await readStdinBounded(180, 450) : '';
    const res = await runHostHook(sub || 'session-start', { client: flags.client || 'claude', stdinText, cwd: flags.cwd || process.cwd(), cfg });
    if (res.output) process.stdout.write(`${res.output}\n`);
    process.exit(0);
  }
  if (cmd === 'hud') {
    const { runStatuslineHud } = await import('../surface/hooks.mjs');
    process.stdout.write(`${runStatuslineHud({ format: flags.format || 'statusline', cfg })}\n`);
    process.exit(0);
  }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    process.stdout.write(`collab-hub ${PKG_VERSION}\n`);
    return true;
  }
  ensureRuntimeDirs(cfg);
  if (cmd === 'tools') {
    const { probeLocalSurfaces, setToolSlotEnabled, verifyTools } = await import('../core/tools.mjs');
    if (sub === 'disable' || sub === 'enable') {
      if (!pos[2]) throw new Error(`Usage: collab-hub tools ${sub} <tool-name>`);
      out(setToolSlotEnabled(pos[2], sub === 'enable', cfg));
      return true;
    }
    const report = verifyTools({ cfg, writeStatus: Boolean(flags.verify) });
    out({ ...report, local_surfaces: probeLocalSurfaces(cfg) });
    if (flags.verify && !report.ok) process.exitCode = 1;
    return true;
  }
  if (cmd === 'doctor') {
    const { runFleetDoctor } = await import('../core/tools.mjs');
    out({ version: PKG_VERSION, ...runFleetDoctor(cfg) });
    return true;
  }
  if (cmd === 'sandbox-check') {
    const { probeSandbox } = await import('../core/sandbox.mjs');
    out({ version: PKG_VERSION, ...probeSandbox(cfg) });
    return true;
  }
  if (cmd === 'sandbox-exec') {
    const { runSandboxedCommand } = await import('../core/workflow.mjs');
    const commandArgs = passthrough.length ? passthrough : pos.slice(1);
    const res = await runSandboxedCommand({ cwd: flags.cwd || process.cwd(), commandArgs, sandboxProfile: flags.profile || 'strict', cfg });
    out(res);
    if (!res.ok) process.exitCode = res.code || 1;
    return true;
  }
  if (cmd === 'sync-hosts') {
    const { syncHosts } = await import('../scripts/sync-hosts.mjs');
    const res = syncHosts({ check: Boolean(flags.check) });
    out(res);
    if (flags.check && !res.ok) process.exitCode = 1;
    return true;
  }
  return false;
}

// A whole JSON message, with no checkout file, ambient command or partial pipe.
async function readMessage(invalid) {
  if (process.stdin.isTTY) throw invalid();
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 262144) throw invalid();
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
  catch { throw invalid(); }
}

async function readAssignment(cmd, flags) {
  if (!Object.hasOwn(flags, 'assignment')) return;
  if (cmd !== 'delegate' || process.argv.length !== 4 || process.argv[3] !== '--assignment=-') {
    throw makeError('INVALID_DELEGATE', 'Use delegate --assignment=- without overrides.');
  }
  const invalid = () => makeError('INVALID_DELEGATE', 'Expected one complete team assignment on stdin.');
  const args = await readMessage(invalid);
  if (args?.team !== true || typeof args.delegate !== 'string') throw invalid();
  return args;
}

async function main() {
  if (process.argv[2] === 'release') {
    const { release } = await import('./release.mjs');
    return out(release(process.argv.slice(3)));
  }
  const { cmd, sub, pos, flags, passthrough } = parseArgs(process.argv.slice(2));
  if (cmd === 'compare') {
    const invalid = () => makeError('INVALID_COMPARISON', 'Use compare with one measurement report on stdin.');
    if (process.argv.length !== 3) throw invalid();
    const { compareMethods } = await import('../core/experience.mjs');
    out(compareMethods(await readMessage(invalid)));
    return;
  }
  const assignment = await readAssignment(cmd, flags);
  const cfg = resolveRuntimeConfig();
  if (await runFastCommand(cmd, sub, pos, flags, passthrough, cfg)) return;

  const [{ openDb }, { createHttpServer }, { startMcpStdio, handleDelegate }, { closeBatonPool }, { runDbCommand }] = await Promise.all([
    import('../core/db.mjs'),
    import('../surface/http.mjs'),
    import('../surface/mcp.mjs'),
    import('../drivers/dsh.mjs'),
    import('./cli-commands.mjs'),
  ]);
  const db = await commandDatabase(cmd, flags, cfg.dbPath, openDb);
  if (cmd === 'mcp') { startMcpStdio(db, cfg); return; }
  if (cmd === 'serve') {
    const port = Number(flags.port || cfg.port);
    const runCfg = { ...cfg, port };
    const { server } = createHttpServer(db, runCfg);
    server.listen(port, runCfg.host, () => {
      process.stdout.write(`CollabHub v${PKG_VERSION} listening on http://${runCfg.host}:${port} (db=${runCfg.dbPath})\n`);
    });
    const stop = () => { server.close(() => { db.close(); process.exit(0); }); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  try {
    const result = assignment ? await handleDelegate(db, assignment, cfg) : await runDbCommand(db, cmd, sub, flags, cfg);
    if (result !== null) {
      out(result);
      if ((['goal','delegate','collect'].includes(cmd) && result.ok === false) || hasUnsuccessfulCheckedWorkerResult(cmd, flags, result, db)) process.exitCode = 1;
    } else {
      process.stdout.write(`CollabHub v${PKG_VERSION} — Modular Multi-Agent Control Plane\nCommands: serve | mcp | status | doctor | sandbox-check | sandbox-exec | sync-hosts [--check] | goal | run | delegate | race | resume | poll | collect | compare | steer | merge | release | preview | git-setup | remove-worktree | review [--working] | reconcile | tools [--verify|enable|disable] | import-v7 | muse-extract | hook | hud\n`);
    }
  } finally {
    closeBatonPool();
    db.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ ok: false, code: err.code || 'ERROR', error: err.message })}\n`);
  process.exit(1);
});
