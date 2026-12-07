#!/usr/bin/env node
import { ensureRuntimeDirs, PKG_VERSION, resolveRuntimeConfig } from '../core/config.mjs';
import { openDb } from '../core/db.mjs';
import { probeSandbox } from '../core/sandbox.mjs';
import { probeLocalSurfaces, runFleetDoctor, verifyTools } from '../core/tools.mjs';
import { syncHosts } from '../scripts/sync-hosts.mjs';
import { runHostHook, runStatuslineHud } from '../surface/hooks.mjs';
import { createHttpServer } from '../surface/http.mjs';
import { startMcpStdio } from '../surface/mcp.mjs';
import { closeBatonPool } from '../drivers/dsh.mjs';
import { runDbCommand } from './cli-commands.mjs';

const BOOL_FLAGS = new Set([
  'execute', 'working', 'remove', 'check', 'verify', 'cancel', 'dry-run', 'compress',
  'fact-lock', 'delete-branch', 'no-worktree', 'worktree', 'allow-failover', 'poll-remote', 'execute-review',
]);

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const key = a.slice(2);
        const takesVal = !BOOL_FLAGS.has(key) || (key === 'verify' && argv[i + 1] && !argv[i + 1].startsWith('--') && pos[0] !== 'tools');
        if (takesVal && argv[i + 1] && !argv[i + 1].startsWith('--')) { flags[key] = argv[i + 1]; i += 1; }
        else flags[key] = true;
      }
    } else pos.push(a);
  }
  return { cmd: pos[0] || 'help', sub: pos[1] || '', pos, flags };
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

async function runFastCommand(cmd, sub, flags, cfg) {
  if (cmd === 'hook') {
    const ev = sub || 'session-start';
    const needsStdin = ['prompt-route', 'user-prompt-submit', 'before-agent', 'stop', 'after-agent'].includes(ev);
    const stdinText = needsStdin ? await readStdinBounded(180, 450) : '';
    const res = await runHostHook(ev, { client: flags.client || 'claude', stdinText, cwd: flags.cwd || process.cwd(), cfg });
    if (res.output) process.stdout.write(`${res.output}\n`);
    process.exit(0);
  }
  if (cmd === 'hud') {
    process.stdout.write(`${runStatuslineHud({ format: flags.format || 'statusline', cfg })}\n`);
    process.exit(0);
  }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    process.stdout.write(`collab-hub ${PKG_VERSION}\n`);
    return true;
  }
  ensureRuntimeDirs(cfg);
  if (cmd === 'tools') {
    const report = verifyTools({ cfg, writeStatus: Boolean(flags.verify) });
    out({ ...report, local_surfaces: probeLocalSurfaces(cfg) });
    if (flags.verify && !report.ok) process.exitCode = 1;
    return true;
  }
  if (cmd === 'doctor') { out({ version: PKG_VERSION, ...runFleetDoctor(cfg) }); return true; }
  if (cmd === 'sandbox-check') { out({ version: PKG_VERSION, ...probeSandbox(cfg) }); return true; }
  if (cmd === 'sync-hosts') {
    const res = syncHosts({ check: Boolean(flags.check) });
    out(res);
    if (flags.check && !res.ok) process.exitCode = 1;
    return true;
  }
  return false;
}

async function main() {
  const { cmd, sub, flags } = parseArgs(process.argv.slice(2));
  const cfg = resolveRuntimeConfig();
  if (await runFastCommand(cmd, sub, flags, cfg)) return;

  const db = openDb(cfg.dbPath);
  if (cmd === 'mcp') { startMcpStdio(db, cfg); return; }
  if (cmd === 'serve') {
    const port = Number(flags.port || cfg.port);
    const runCfg = { ...cfg, port };
    const { server, getPairingCode } = createHttpServer(db, runCfg);
    server.listen(port, runCfg.host, () => {
      process.stdout.write(`CollabHub v${PKG_VERSION} listening on http://${runCfg.host}:${port} (db=${runCfg.dbPath})\n`);
      process.stdout.write(process.stdout.isTTY
        ? `One-time browser pairing code (console only): ${getPairingCode()}\n`
        : 'Browser pairing: unlock via Windows Hello in Web UI (pairing code hidden from log files)\n');
    });
    const stop = () => { server.close(() => { db.close(); process.exit(0); }); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  try {
    const result = await runDbCommand(db, cmd, sub, flags, cfg);
    if (result !== null) out(result);
    else process.stdout.write(`CollabHub v${PKG_VERSION} — Modular Multi-Agent Control Plane\nCommands: serve | mcp | status | doctor | sandbox-check | sync-hosts [--check] | run | delegate | race | resume | poll | steer | approve | merge | preview | git-setup | remove-worktree | review [--working] | reconcile | tools --verify | import-v7 | muse-extract | hook | hud\n`);
  } finally {
    closeBatonPool();
    db.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ ok: false, code: err.code || 'ERROR', error: err.message, ...(err.approval_id ? { approval_id: err.approval_id } : {}) })}\n`);
  process.exit(1);
});
