import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFlag, splitCsv } from './cli-args.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const V6_CMDS = new Set(['govern', 'fleet', 'war-room', 'routines', 'microapps', 'arena']);

function normalizeCrossOsPath(p) {
  if (!p || typeof p !== 'string' || process.platform === 'win32') return p;
  const m = /^([a-zA-Z]):[\\/](.*)$/.exec(p);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replaceAll('\\', '/')}` : p;
}

export function readPkgVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version || '6.0.0'; } catch { return '6.0.0'; }
}

function resolveFastDataDir() {
  if (process.env.COLLAB_HUB_DATA_DIR) return normalizeCrossOsPath(process.env.COLLAB_HUB_DATA_DIR);
  const envRoot = process.env.COLLAB_HUB_APP_ROOT || process.env.COLLAB_HUB_HOME;
  if (envRoot) return path.join(normalizeCrossOsPath(envRoot), 'data');
  try {
    const boot = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.collab-hub.local.json'), 'utf8'));
    if (boot?.appRoot) return path.join(normalizeCrossOsPath(boot.appRoot), 'data');
  } catch { /* fallback to home */ }
  return path.join(os.homedir(), '.collab-hub', 'data');
}

async function readStdinBounded(timeoutMs = 300, maxBytes = 256 * 1024) {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      process.stdin.off('data', onData).off('end', finish).off('error', finish);
      try { process.stdin.pause(); process.stdin.unref?.(); } catch { /* ignore */ }
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (size + buf.length > maxBytes) { chunks.push(buf.subarray(0, Math.max(0, maxBytes - size))); size = maxBytes; finish(); return; }
      chunks.push(buf); size += buf.length;
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.on('data', onData).on('end', finish).on('error', finish).resume();
  });
}

export function printFastHelp() {
  console.log([
    `CollabHub v${readPkgVersion()} -- Zero-Dependency Local-First AI Management & Engineering Workbench`,
    '',
    'Start in 30 Seconds: npm start | collab-hub setup --confirm | collab-hub cockpit',
    'v7 Modules: module [list|status|verify|enable|disable|swap|allow-root|pack-bundle|sync-clients|review-lens|audit-verify|canary-upgrade|roi]',
    'Swarm Cortex: swarm [list|admit|create|status|fanout|post|board|claim|review|verify|land|monitor|swap|salvage|retire|set-state|replay]',
    'v6 Governance: govern [overview|pause|rot] | fleet | war-room | routines | microapps | arena | acp | benchmark-v6 [--workers 3000]',
    'Core: start|dashboard [--port 5290 --json] | mcp [--profile micro|core|cockpit|full] | hook [session-start|post-tool|stop]',
    'Views: hud [--format statusline|card|json --watch] | tui [--demo --fps 8] | glance [--json] | brief [--dir D]',
    'Tasks: doctor [--backup] | backup | usage [--audit|--traces] | plan | dispatch | poll | tasks | cancel | logs | resume | workflow',
    'Envs & Sessions: env create|handoff|run|ask|mcp|export|status|list|remove | session providers|list|get|create|resume|review|reconcile|handoff|returns|attach-return|receive-return',
    'Tools: graph | quality | arch-health | compress | approvals | room | consensus | evolve | merge-queue | --version | --help',
  ].join('\n'));
}

export function readFastStatusline() {
  try {
    const fd = fs.openSync(path.join(resolveFastDataDir(), 'statusline.txt'), 'r');
    try {
      const st = fs.fstatSync(fd);
      if (Date.now() - st.mtimeMs < 35000 && st.size > 0) return fs.readFileSync(fd, 'utf8');
    } finally { fs.closeSync(fd); }
  } catch { /* fall through to SQLite HUD */ }
  return null;
}

export async function runFastCommand(cmd, rawArgs) {
  if (cmd === 'mcp') {
    const rawTools = getFlag(rawArgs, '--tools', null);
    (await import('./mcp-server.mjs')).startMcpStdioServer({ profile: getFlag(rawArgs, '--profile', null) || null, allowlist: rawTools ? splitCsv(rawTools) : null });
  } else if (cmd === 'hook') {
    let db = null;
    try {
      const [{ WORKSPACE_ROOT, ensureRuntimeDirs }, { openHubDb }, { runLifecycleHook }] = await Promise.all([import('./config.mjs'), import('./db.mjs'), import('./session-hooks.mjs')]);
      ensureRuntimeDirs(); db = openHubDb();
      const client = getFlag(rawArgs, '--client', 'antigravity') || 'antigravity';
      const mode = getFlag(rawArgs, '--mode', process.env.COLLAB_HUB_BRIEF_MODE || null) || undefined;
      const workspaceRoot = getFlag(rawArgs, '--dir', WORKSPACE_ROOT) || WORKSPACE_ROOT;
      let event = 'session-start';
      for (let i = 0; i < rawArgs.length; i += 1) {
        if (['--client', '--mode', '--dir'].includes(rawArgs[i])) i += 1;
        else if (!rawArgs[i].startsWith('-')) event = rawArgs[i];
      }
      let payload = {};
      try { const raw = await readStdinBounded(300); if (raw.trim()) payload = JSON.parse(raw); } catch { /* fail-open */ }
      console.log(JSON.stringify(runLifecycleHook(db, { event, client, payload, workspaceRoot, ...(mode ? { mode } : {}) })));
    } catch { console.log('{}'); } finally { try { db?.close(); } catch { /* ignore */ } }
  } else if (cmd === 'env') {
    try { process.exitCode = await (await import('./task-env.mjs')).taskEnvCli(rawArgs); } catch (err) { console.error(JSON.stringify({ ok: false, error: err.message })); process.exitCode = 1; }
  } else if (cmd === 'module' || cmd === 'modules') {
    await (await import('./cli-module.mjs')).runModuleCli(rawArgs);
  } else if (cmd === 'swarm') {
    try {
      const out = (await import('./cli-swarm.mjs')).runSwarmCli(rawArgs);
      console.log(JSON.stringify(out, null, 2));
    } catch (err) {
      console.error(JSON.stringify({ ok: false, error: err.message, code: err.code || 'SWARM_ERROR' }));
      process.exitCode = 1;
    }
  } else if (cmd === 'acp') {
    const [{ DASHBOARD_HOST, DASHBOARD_PORT }, acp] = await Promise.all([import('./config.mjs'), import('./acp-bridge.mjs')]);
    console.log(JSON.stringify(acp.getProtocolConvergenceInfo(`http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`), null, 2));
  } else if (cmd === 'benchmark-v6' || V6_CMDS.has(cmd)) {
    const [{ ensureRuntimeDirs }, { openHubDb }, v6] = await Promise.all([import('./config.mjs'), import('./db.mjs'), import('./collab-v6.mjs')]);
    if (cmd !== 'benchmark-v6') ensureRuntimeDirs();
    const db = openHubDb(cmd === 'benchmark-v6' ? ':memory:' : undefined);
    try {
      let out;
      if (cmd === 'benchmark-v6') {
        const count = Math.max(10, Math.min(3000, Number(getFlag(rawArgs, '--workers', '3000')) || 3000));
        const t0 = performance.now();
        const ingest = v6.heartbeatLogicalWorkersBatch(db, Array.from({ length: count }, (_, i) => ({
          worker_id: `bench-w-${i + 1}`, pool_tier: i < 8 ? 'tier_a_physical' : 'tier_b_logical',
          role: i % 16 === 0 ? 'chief' : 'specialist', chief_id: i % 16 === 0 ? null : `bench-w-${Math.floor(i / 16) * 16 + 1}`,
          cluster_key: `cluster-${Math.floor(i / 150) + 1}`, state: i % 3 === 0 ? 'active' : 'idle',
          monthly_budget_usd: 20, monthly_spent_usd: Number(((i % 10) * 0.4).toFixed(2)),
        })));
        const ingestMs = +(performance.now() - t0).toFixed(2);
        const t1 = performance.now();
        const rollup = v6.getFleetOverview(db);
        out = { database: ':memory:', workers_ingested: count, batch_commit_ms: ingestMs, rollup_read_ms: +(performance.now() - t1).toFixed(2), total_workers: rollup.total_workers, cluster_count: rollup.cluster_count, active_workers: rollup.active_workers, idle_workers: rollup.idle_workers, paused_workers: rollup.paused_workers, rational_idle_pct: rollup.rational_idle_pct, ingest };
      } else if (cmd === 'govern') {
        const sub = rawArgs[0] || 'overview';
        out = sub === 'pause' ? v6.toggleFleetPause(db, { paused: rawArgs.includes('--on') || !rawArgs.includes('--off'), reason: getFlag(rawArgs, '--reason', 'operator cli pause') })
          : sub === 'rot' ? v6.auditRuleRot(db) : v6.getGovernanceOverview(db);
      } else {
        out = ({ fleet: () => v6.getFleetOverview(db), 'war-room': () => ({ war_rooms: v6.listWarRooms(db) }), routines: () => ({ routines: v6.listRoutines(db) }), microapps: () => ({ microapps: v6.listMicroapps(db) }), arena: () => ({ runs: v6.listArenaRuns(db) }) })[cmd]();
      }
      console.log(JSON.stringify(out, null, 2));
    } finally { db.close(); }
  }
}
