#!/usr/bin/env node
/**
 * CollabHub v6.0 — Ultra-Fast Lazy-Import CLI Entrypoint
 *
 * Zero eager imports of heavy runtime modules at top-level:
 * - Enables Node 22.8+ V8 compile cache when supported.
 * - Answers `--version`, `hud --format statusline` (via materialized statusline.txt),
 *   `mcp`, `hook`, and v6 governance/fleet/ACP subcommands with minimal module load.
 * - Falls back seamlessly to `../src/cli-full.mjs` for all existing v1-v5 subcommands.
 */
import fs from 'node:fs';
import moduleApi from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const [cmd, ...rawArgs] = process.argv.slice(2);

function normalizeCrossOsPath(p) {
  if (!p || typeof p !== 'string') return p;
  if (process.platform !== 'win32') {
    const m = /^([a-zA-Z]):[\\/](.*)$/.exec(p);
    if (m) return `/mnt/${m[1].toLowerCase()}/${m[2].replaceAll('\\', '/')}`;
  }
  return p;
}

function readPkgVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version || '6.0.0';
  } catch {
    return '6.0.0';
  }
}

function resolveFastDataDir() {
  if (process.env.COLLAB_HUB_DATA_DIR) {
    return normalizeCrossOsPath(process.env.COLLAB_HUB_DATA_DIR);
  }
  if (process.env.COLLAB_HUB_APP_ROOT || process.env.COLLAB_HUB_HOME) {
    return path.join(normalizeCrossOsPath(process.env.COLLAB_HUB_APP_ROOT || process.env.COLLAB_HUB_HOME), 'data');
  }
  try {
    const localFile = path.join(REPO_ROOT, '.collab-hub.local.json');
    if (fs.existsSync(localFile)) {
      const boot = JSON.parse(fs.readFileSync(localFile, 'utf8'));
      if (boot?.appRoot) return path.join(normalizeCrossOsPath(boot.appRoot), 'data');
    }
  } catch { /* fallback to home */ }
  return path.join(os.homedir(), '.collab-hub', 'data');
}

function getFlag(args, name, fallback = null) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  const pref = `${name}=`;
  const hit = args.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : fallback;
}

async function readStdinBounded(timeoutMs = 300, maxBytes = 256 * 1024) {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onErr);
      try { process.stdin.pause(); } catch {}
      try { process.stdin.unref?.(); } catch {}
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (size + buf.length > maxBytes) {
        chunks.push(buf.subarray(0, Math.max(0, maxBytes - size)));
        size = maxBytes;
        finish();
        return;
      }
      chunks.push(buf);
      size += buf.length;
    };
    const onEnd = () => finish();
    const onErr = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onErr);
    process.stdin.resume();
  });
}

function printFastHelp() {
  const ver = readPkgVersion();
  console.log([
    `CollabHub v${ver} -- Zero-Dependency Local-First AI Management & Engineering Workbench`,
    '',
    'Start in 30 Seconds:',
    '  npm start                          Launch Web Workbench at http://127.0.0.1:5290 (Demo: /?demo=1)',
    '  collab-hub setup --confirm         Auto-detect AI clients, MCP profiles, HUD & lifecycle hooks',
    '  collab-hub cockpit                 Auto-start daemon and open Resident Floating Cockpit',
    '',
    'v7 Modular Kernel, Detachable Packs & 5-Pillar Governance:',
    '  module [list|status|verify]        Inspect modules.json, Spec-vs-Status receipts & 5-pillar fitness gates',
    '  module enable|disable <id>         Hot-toggle detachable capability packs via local override',
    '  module swap <slot> <provider>      Hot-swap capability slot provider without mutating modules.json',
    '  module sync-clients [--confirm]    Compile zero-drift plugin/AGENTS.md/SKILL.md dialects',
    '',
    'v6 Governance, Fleet, Arena & Protocols:',
    '  govern [overview|pause|rot]        Constitutional charter, 3-tier governance, emergency pause & rule-rot audit',
    '  fleet                              O(clusters) logical fleet overview (3 to 3,000 workers)',
    '  war-room                           List file-handoff War Rooms and typed artifact slots',
    '  routines                           List event-first coalesced automation routines',
    '  microapps                          List declarative zero-HTML outcome microapps',
    '  arena                              List Blind-Room Arena runs and 4-tier Truth Ladder verdicts',
    '  acp                                Print 4-standard protocol convergence descriptor (ACP/MCP/AG-UI/A2A)',
    '  benchmark-v6 [--workers 3000]      Run in-memory 3,000-worker WAL batch & rollup benchmark (never touches hub.db)',
    '',
    'Core Operations & Mission Control:',
    '  start | dashboard [--port 5290] [--json]   Start Web Workbench, SSE & Streamable HTTP /mcp server',
    '  mcp [--profile micro|core|cockpit|full]  Start 57-tool SEP-1865 MCP stdio server',
    '  hook [session-start|post-tool|stop] [--client antigravity|claude] [--mode standard|glance]',
    '  hud [--format statusline|card|json --watch]   Live StatusLine & Cyber-HUD',
    '  tui [--demo --fps 8]               Launch 24-bit TrueColor Terminal Cockpit',
    '  glance [--json] | brief [--dir D]  Compact live Attention Queue & Session Brief',
    '  doctor [--backup] | backup         System health diagnostic & hot SQLite VACUUM INTO backup',
    '  usage [--audit|--traces]           Real-time cross-agent token, cost, cache & OTLP traces',
    '  plan | dispatch | poll | tasks | cancel | logs | resume | workflow',
    '  env create|handoff|run|ask|mcp|export|status|list|remove   Work in an independent task environment (env help)',
    '  session providers [--provider ID] [--runtime native|wsl] [--check-login]',
    '  session list|get|create|resume|review|reconcile --provider ID --dir PATH [--session-id ID] [--prompt TEXT]',
    '  graph | quality | arch-health | compress | approvals | room | consensus | evolve | merge-queue',
    '  --version | --help                 Print version or this help screen (zero SQLite / zero disk writes)',
  ].join('\n'));
}

// Resolve help before any command can start services, open the ledger or change fleet state.
const optionEnd = rawArgs.indexOf('--');
const options = optionEnd < 0 ? rawArgs : rawArgs.slice(0, optionEnd);
const shortHelp = options.includes('-h') && (await import('../src/cli-args.mjs')).parseArgs(options).positionals.includes('-h');
if (cmd === 'env' && (options.includes('--help') || shortHelp)) {
  process.exit(await (await import('../src/task-env.mjs')).taskEnvCli(['help']));
}
if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help' || options.includes('--help') || shortHelp) {
  printFastHelp();
  process.exit(0);
}

if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
  console.log(readPkgVersion());
  process.exit(0);
}

try {
  if (typeof moduleApi.enableCompileCache === 'function') {
    moduleApi.enableCompileCache();
  }
} catch { /* compile cache optional */ }

if (
  cmd === 'hud'
  && getFlag(rawArgs, '--format', 'statusline') === 'statusline'
  && !rawArgs.includes('--fresh')
  && !rawArgs.includes('--json')
  && !rawArgs.includes('--watch')
) {
  try {
    const statusFile = path.join(resolveFastDataDir(), 'statusline.txt');
    if (fs.existsSync(statusFile)) {
      const st = fs.statSync(statusFile);
      if ((Date.now() - st.mtimeMs) < 35000 && st.size > 0) {
        process.stdout.write(fs.readFileSync(statusFile, 'utf8'));
        process.exit(0);
      }
    }
  } catch { /* fall through to SQLite HUD */ }
}

if (cmd === 'mcp') {
  let profile = null;
  let allowlist = null;
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === '--profile' && i + 1 < rawArgs.length) {
      profile = rawArgs[++i] || null;
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length) || null;
    } else if (arg === '--tools' && i + 1 < rawArgs.length) {
      allowlist = rawArgs[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--tools=')) {
      allowlist = arg.slice('--tools='.length).split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  const { startMcpStdioServer } = await import('../src/mcp-server.mjs');
  startMcpStdioServer({ profile, allowlist });
} else if (cmd === 'hook') {
  let db = null;
  try {
    const [{ WORKSPACE_ROOT, ensureRuntimeDirs }, { openHubDb }, { runLifecycleHook }] = await Promise.all([
      import('../src/config.mjs'),
      import('../src/db.mjs'),
      import('../src/session-hooks.mjs'),
    ]);
    ensureRuntimeDirs();
    db = openHubDb();
    let client = 'antigravity';
    let event = 'session-start';
    let mode = process.env.COLLAB_HUB_BRIEF_MODE || undefined;
    let workspaceRoot = WORKSPACE_ROOT;
    for (let i = 0; i < rawArgs.length; i += 1) {
      const a = rawArgs[i];
      if (a === '--client' && i + 1 < rawArgs.length) client = rawArgs[++i] || client;
      else if (a.startsWith('--client=')) client = a.slice('--client='.length) || client;
      else if (a === '--mode' && i + 1 < rawArgs.length) mode = rawArgs[++i] || mode;
      else if (a.startsWith('--mode=')) mode = a.slice('--mode='.length) || mode;
      else if (a === '--dir' && i + 1 < rawArgs.length) workspaceRoot = rawArgs[++i] || workspaceRoot;
      else if (a.startsWith('--dir=')) workspaceRoot = a.slice('--dir='.length) || workspaceRoot;
      else if (!a.startsWith('-')) event = a;
    }
    let payload = {};
    try {
      const rawStdin = await readStdinBounded(300);
      if (rawStdin && rawStdin.trim()) payload = JSON.parse(rawStdin);
    } catch { /* fail-open on invalid stdin */ }
    console.log(JSON.stringify(runLifecycleHook(db, {
      event,
      client,
      payload,
      workspaceRoot,
      ...(mode ? { mode } : {}),
    })));
  } catch {
    console.log('{}');
  } finally {
    try { db?.close(); } catch {}
  }
} else if (cmd === 'env') {
  try {
    process.exitCode = await (await import('../src/task-env.mjs')).taskEnvCli(rawArgs);
  } catch (error) {
    console.error(JSON.stringify({ok:false,error:error.message}));
    process.exitCode = 1;
  }
} else if (cmd === 'module' || cmd === 'modules') {
  const { runModuleCli } = await import('../src/cli-module.mjs');
  await runModuleCli(rawArgs);
} else if (cmd === 'acp') {
  const [{ DASHBOARD_HOST, DASHBOARD_PORT }, acp] = await Promise.all([
    import('../src/config.mjs'),
    import('../src/acp-bridge.mjs'),
  ]);
  console.log(JSON.stringify(acp.getProtocolConvergenceInfo(`http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`), null, 2));
} else if (cmd === 'benchmark-v6') {
  const [{ openHubDb }, v6] = await Promise.all([
    import('../src/db.mjs'),
    import('../src/collab-v6.mjs'),
  ]);
  const db = openHubDb(':memory:');
  try {
    const count = Math.max(10, Math.min(3000, Number(getFlag(rawArgs, '--workers', '3000')) || 3000));
    const t0 = performance.now();
    const batch = Array.from({ length: count }, (_, i) => ({
      worker_id: `bench-w-${i + 1}`,
      pool_tier: i < 8 ? 'tier_a_physical' : 'tier_b_logical',
      role: i % 16 === 0 ? 'chief' : 'specialist',
      chief_id: i % 16 === 0 ? null : `bench-w-${Math.floor(i / 16) * 16 + 1}`,
      cluster_key: `cluster-${Math.floor(i / 150) + 1}`,
      state: i % 3 === 0 ? 'active' : 'idle',
      monthly_budget_usd: 20,
      monthly_spent_usd: Number(((i % 10) * 0.4).toFixed(2)),
    }));
    const ingest = v6.heartbeatLogicalWorkersBatch(db, batch);
    const ingestMs = +(performance.now() - t0).toFixed(2);
    const t1 = performance.now();
    const rollup = v6.getFleetOverview(db);
    const rollupMs = +(performance.now() - t1).toFixed(2);
    console.log(JSON.stringify({
      database: ':memory:',
      workers_ingested: count,
      batch_commit_ms: ingestMs,
      rollup_read_ms: rollupMs,
      total_workers: rollup.total_workers,
      cluster_count: rollup.cluster_count,
      active_workers: rollup.active_workers,
      idle_workers: rollup.idle_workers,
      paused_workers: rollup.paused_workers,
      rational_idle_pct: rollup.rational_idle_pct,
      ingest,
    }, null, 2));
  } finally {
    db.close();
  }
} else if (['govern', 'fleet', 'war-room', 'routines', 'microapps', 'arena'].includes(cmd || '')) {
  const [{ ensureRuntimeDirs }, { openHubDb }, v6] = await Promise.all([
    import('../src/config.mjs'),
    import('../src/db.mjs'),
    import('../src/collab-v6.mjs'),
  ]);
  ensureRuntimeDirs();
  const db = openHubDb();
  try {
    const sub = rawArgs[0] || 'overview';
    if (cmd === 'govern') {
      if (sub === 'pause') {
        console.log(JSON.stringify(v6.toggleFleetPause(db, { paused: rawArgs.includes('--on') || !rawArgs.includes('--off'), reason: getFlag(rawArgs, '--reason', 'operator cli pause') }), null, 2));
      } else if (sub === 'rot') {
        console.log(JSON.stringify(v6.auditRuleRot(db), null, 2));
      } else {
        console.log(JSON.stringify(v6.getGovernanceOverview(db), null, 2));
      }
    } else if (cmd === 'fleet') {
      console.log(JSON.stringify(v6.getFleetOverview(db), null, 2));
    } else if (cmd === 'war-room') {
      console.log(JSON.stringify({ war_rooms: v6.listWarRooms(db) }, null, 2));
    } else if (cmd === 'routines') {
      console.log(JSON.stringify({ routines: v6.listRoutines(db) }, null, 2));
    } else if (cmd === 'microapps') {
      console.log(JSON.stringify({ microapps: v6.listMicroapps(db) }, null, 2));
    } else if (cmd === 'arena') {
      console.log(JSON.stringify({ runs: v6.listArenaRuns(db) }, null, 2));
    }
  } finally {
    db.close();
  }
} else {
  await import('../src/cli-full.mjs');
}
