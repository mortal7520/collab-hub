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

try {
  if (typeof moduleApi.enableCompileCache === 'function') {
    moduleApi.enableCompileCache();
  }
} catch { /* compile cache optional */ }

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const [cmd, ...rawArgs] = process.argv.slice(2);

function readPkgVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version || '6.0.0';
  } catch {
    return '6.0.0';
  }
}

function resolveFastDataDir() {
  if (process.env.COLLAB_HUB_APP_ROOT || process.env.COLLAB_HUB_HOME) {
    return path.join(process.env.COLLAB_HUB_APP_ROOT || process.env.COLLAB_HUB_HOME, 'data');
  }
  try {
    const localFile = path.join(REPO_ROOT, '.collab-hub.local.json');
    if (fs.existsSync(localFile)) {
      const boot = JSON.parse(fs.readFileSync(localFile, 'utf8'));
      if (boot?.appRoot) return path.join(boot.appRoot, 'data');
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

if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
  console.log(readPkgVersion());
  process.exit(0);
}

if (cmd === 'hud' && getFlag(rawArgs, '--format', '') === 'statusline' && !rawArgs.includes('--fresh') && !rawArgs.includes('--json')) {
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
  const [{ ensureRuntimeDirs }, { openHubDb }, { runLifecycleHook }] = await Promise.all([
    import('../src/config.mjs'),
    import('../src/db.mjs'),
    import('../src/session-hooks.mjs'),
  ]);
  ensureRuntimeDirs();
  const db = openHubDb();
  try {
    const event = rawArgs[0] || getFlag(rawArgs, '--event', 'SessionStart');
    const dir = getFlag(rawArgs, '--dir', process.cwd());
    const res = await runLifecycleHook(db, { event, projectDir: dir, args: rawArgs });
    if (res && typeof res === 'string') process.stdout.write(res);
    else if (res) console.log(JSON.stringify(res, null, 2));
  } finally {
    db.close();
  }
} else if (['govern', 'fleet', 'war-room', 'routines', 'microapps', 'arena', 'acp', 'benchmark-v6'].includes(cmd || '')) {
  const [{ ensureRuntimeDirs }, { openHubDb }, v6, acp] = await Promise.all([
    import('../src/config.mjs'),
    import('../src/db.mjs'),
    import('../src/collab-v6.mjs'),
    import('../src/acp-bridge.mjs'),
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
    } else if (cmd === 'acp') {
      console.log(JSON.stringify(acp.getProtocolConvergenceInfo('http://127.0.0.1:5290'), null, 2));
    } else if (cmd === 'benchmark-v6') {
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
        workers_ingested: count,
        batch_commit_ms: ingestMs,
        rollup_read_ms: rollupMs,
        clusters: rollup.clusters.length,
        totals: rollup.totals,
        ingest,
      }, null, 2));
    }
  } finally {
    db.close();
  }
} else {
  await import('../src/cli-full.mjs');
}
