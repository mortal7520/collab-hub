import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { APP_ROOT, DB_PATH, INTEGRATIONS, MAIL_PORT, WORKSPACE_ROOT, WORKTREE_DIR, checkVersionDrift } from './config.mjs';
import { getMemberStatuses, logEvent } from './db.mjs';
import { probeMailHub } from './prober.mjs';
import { getCassStats, getToolkitStatus } from './toolkit.mjs';
import { listWorktrees } from './worktree.mjs';

const execFileAsync = promisify(execFile);

/**
 * List 1-level project subdirectories under WORKSPACE_ROOT (identifying Git repos) for UI/CLI convenience.
 */
export function listWorkspaceProjects(workspaceRoot = WORKSPACE_ROOT) {
  if (!fs.existsSync(workspaceRoot)) return [];
  const entries = fs.readdirSync(workspaceRoot, { withFileTypes: true });
  const projects = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const full = path.join(workspaceRoot, e.name);
    let isGit = false;
    try { isGit = fs.existsSync(path.join(full, '.git')); } catch {}
    projects.push({ name: e.name, path: full, is_git: isGit });
  }
  projects.sort((a, b) => Number(b.is_git) - Number(a.is_git) || a.name.localeCompare(b.name));
  let rootIsGit = false;
  try { rootIsGit = fs.existsSync(path.join(workspaceRoot, '.git')); } catch {}
  if (rootIsGit) {
    const resolvedRoot = path.resolve(workspaceRoot);
    projects.unshift({
      name: path.basename(resolvedRoot) || 'workspace',
      path: resolvedRoot,
      is_git: true,
    });
  }
  return projects;
}

/**
 * Hot SQLite backup via `VACUUM INTO` (safe while WAL writers are active) into `<APP_ROOT>/backups/`.
 * Automatically prunes older hub-snapshot-*.db backups keeping the most recent `keepLast`.
 */
export function createHotBackup(db, { backupDir = path.join(APP_ROOT, 'backups'), keepLast = 10 } = {}) {
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `hub-snapshot-${stamp}.db`;
  const target = path.join(backupDir, fileName);
  const escaped = target.replaceAll("'", "''");
  db.exec(`VACUUM INTO '${escaped}';`);
  const stat = fs.statSync(target);

  // Prune old snapshots beyond keepLast
  const snaps = fs.readdirSync(backupDir)
    .filter((f) => /^hub-snapshot-.+\.db$/.test(f))
    .sort()
    .reverse();
  const pruned = [];
  for (const old of snaps.slice(Math.max(1, keepLast))) {
    try {
      fs.unlinkSync(path.join(backupDir, old));
      pruned.push(old);
    } catch {}
  }

  logEvent(db, { eventType: 'system.backup', actor: 'collab-hub', payload: { path: target, bytes: stat.size, pruned: pruned.length } });
  return { ok: true, backup_path: target, size_bytes: stat.size, retained: Math.min(snaps.length, keepLast), pruned };
}

const CUSTOM_PROBE_TTL_MS = 30000;
const CUSTOM_PROBE_STALE_MS = 120000;
const customProbeCache = new Map();
const customProbeInFlight = new Map();

function runSingleCustomProbe(probe) {
  const key = `${probe.id}:${probe.file}:${JSON.stringify(probe.args || [])}`;
  if (customProbeInFlight.has(key)) return customProbeInFlight.get(key);
  const timeoutMs = Math.min(Math.max(Number(probe.timeoutMs) || 6000, 1000), 15000);
  const p = execFileAsync(
    probe.file,
    Array.isArray(probe.args) ? probe.args.map(String) : [],
    { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 },
  )
    .then(({ stdout }) => {
      const parsed = JSON.parse(String(stdout || '').trim() || '{}');
      const status = ['pass', 'warn', 'fail'].includes(parsed.status)
        ? parsed.status
        : (parsed.ok === false ? 'fail' : 'pass');
      const detail = typeof parsed.detail === 'string' && parsed.detail
        ? parsed.detail
        : JSON.stringify(parsed).slice(0, 200);
      const res = { id: probe.id, status, detail };
      customProbeCache.set(key, { value: res, at: Date.now() });
      return res;
    })
    .catch((err) => {
      const res = {
        id: probe.id,
        status: probe.required ? 'fail' : 'warn',
        detail: `${probe.label || probe.id} unavailable: ${err.message}`,
      };
      customProbeCache.set(key, { value: res, at: Date.now() });
      return res;
    })
    .finally(() => {
      customProbeInFlight.delete(key);
    });
  customProbeInFlight.set(key, p);
  return p;
}

/**
 * Comprehensive 8-point CollabHub system health & integrity diagnostic (`collab_doctor` / `GET /api/doctor`).
 */
export async function runSystemDoctor(db, { dbPath = DB_PATH, worktreeDir = WORKTREE_DIR, force = false, waitCustomMs = 1500 } = {}) {
  if (!db || db.isOpen === false) return;
  const checks = [];

  // 1. SQLite integrity (fast quick_check by default, full integrity_check when force=true)
  try {
    const pragmaSql = force ? 'PRAGMA integrity_check;' : 'PRAGMA quick_check;';
    const res = db.prepare(pragmaSql).get();
    const val = force ? res?.integrity_check : res?.quick_check;
    const ok = val === 'ok';
    const sizeBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    checks.push({ id: 'sqlite_integrity', status: ok ? 'pass' : 'fail', detail: `integrity=${val}, size=${Math.round(sizeBytes / 1024)}KB` });
  } catch (err) {
    checks.push({ id: 'sqlite_integrity', status: 'fail', detail: err.message });
  }

  // 2 & 4 & 9. Run external I/O probes concurrently with non-blocking SWR for slow custom host probes
  const customProbes = (INTEGRATIONS.customHealthProbes || []).filter(
    (probe) => probe && typeof probe.id === 'string' && typeof probe.file === 'string',
  );
  const withTimeout = (promise, ms, fallback) => {
    let timer = null;
    return Promise.race([
      promise.finally(() => { if (timer) clearTimeout(timer); }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
        timer.unref?.();
      }),
    ]);
  };
  const now = Date.now();
  const [mail, cass, customResults] = await Promise.all([
    withTimeout(
      probeMailHub({ force: true }).catch((err) => ({ ok: false, error: err?.message || String(err) })),
      2500,
      { ok: false, error: 'probe_timeout' },
    ),
    withTimeout(
      getCassStats({ timeoutMs: 2500 }).catch(() => ({ ok: false })),
      2800,
      { ok: false, detail: 'cass_timeout' },
    ),
    Promise.all(customProbes.map(async (probe) => {
      const key = `${probe.id}:${probe.file}:${JSON.stringify(probe.args || [])}`;
      const cached = customProbeCache.get(key);
      if (!force && cached && (now - cached.at) < CUSTOM_PROBE_TTL_MS) {
        return cached.value;
      }
      if (!force && cached && (now - cached.at) < CUSTOM_PROBE_STALE_MS) {
        runSingleCustomProbe(probe).catch(() => {});
        return cached.value;
      }
      const running = runSingleCustomProbe(probe);
      if (force) return running;
      return withTimeout(running, Math.max(250, Number(waitCustomMs) || 1500), {
        id: probe.id,
        status: 'warn',
        detail: `${probe.label || probe.id} warming in background (SWR)`,
      });
    })),
  ]);

  if (!db || db.isOpen === false) return;

  const mailRequired = MAIL_PORT !== 0 && Boolean(process.env.COLLAB_HUB_MAIL_PORT || process.env.COLLAB_HUB_MAIL_REQUIRED);
  checks.push({
    id: 'agent_mail_hub',
    status: mail.ok ? 'pass' : (mailRequired ? 'fail' : 'warn'),
    detail: mail.ok
      ? `mcp-agent-mail v${mail.version} online (${mail.url})`
      : `optional companion unreachable (${mail.error || mail.status})`,
  });

  // 3. Installed GitHub Toolkit binaries (5/5)
  const tk = getToolkitStatus();
  const missingTk = ['cass', 'ast_grep', 'beads', 'repomix', 'markitdown'].filter((k) => !tk[k]?.installed);
  checks.push({
    id: 'github_toolkit',
    status: missingTk.length === 0 ? 'pass' : 'warn',
    detail: missingTk.length === 0 ? 'All 5 GitHub tools installed & verified' : `Missing: ${missingTk.join(', ')}`,
  });

  // 4. cass session archive
  checks.push({
    id: 'cass_archive',
    status: cass.ok ? 'pass' : 'warn',
    detail: cass.ok ? `${cass.stats?.conversations ?? 0} conversations / ${cass.stats?.messages ?? 0} messages in local archive` : 'Index not initialized yet',
  });

  // 5. Agent roster readiness
  const members = getMemberStatuses(db);
  const ready = members.filter((m) => ['online', 'idle'].includes(m.state));
  const cooled = members.filter((m) => m.in_cooldown || m.cli_in_cooldown);
  const probedCount = Number(db.prepare('SELECT COUNT(*) AS c FROM member_status').get()?.c || 0);
  const hasOfflineFailure = members.some((m) => ['offline', 'error'].includes(m.state));
  const isFreshRoster = ready.length === 0 && (probedCount === 0 || !hasOfflineFailure);
  checks.push({
    id: 'agent_roster',
    status: ready.length >= 2 ? 'pass' : ((ready.length >= 1 || isFreshRoster) ? 'warn' : 'fail'),
    detail: `${ready.length}/${members.length} ready (${ready.map((m) => m.member).join(', ') || (isFreshRoster ? 'fresh install - run probe or setup' : 'none')})${cooled.length ? `; cooldown: ${cooled.map((m) => m.member).join(',')}` : ''}`,
  });

  // 6. Stalled / uncertain tasks
  const stuck = db.prepare(`SELECT task_id, member, state FROM tasks WHERE state IN ('stalled', 'uncertain', 'needs_input')`).all();
  checks.push({
    id: 'stuck_tasks',
    status: stuck.length === 0 ? 'pass' : 'warn',
    detail: stuck.length === 0 ? 'No stalled or uncertain tasks' : `${stuck.length} task(s) need attention: ${stuck.map((t) => `${t.task_id}(${t.state})`).join(', ')}`,
  });

  // 7. Orphan worktrees check
  const activeWts = listWorktrees(db, { state: 'active' });
  const missingWts = activeWts.filter((w) => !fs.existsSync(w.worktree_path));
  checks.push({
    id: 'worktrees',
    status: missingWts.length === 0 ? 'pass' : 'warn',
    detail: missingWts.length === 0
      ? `${activeWts.length} active worktree(s), all paths valid (${worktreeDir})`
      : `${missingWts.length} active worktree record(s) missing on disk`,
  });

  // 8. Provenance ledger present
  const hasProv = Boolean(tk.provenance?.components && Object.keys(tk.provenance.components).length >= 5);
  checks.push({
    id: 'provenance',
    status: hasProv ? 'pass' : 'warn',
    detail: hasProv ? `${Object.keys(tk.provenance.components).length} upstream components tracked with SHA-256` : 'provenance.json incomplete',
  });

  // 8b. Loaded process vs disk version drift (detects stale IDE stdio MCP processes)
  const drift = checkVersionDrift();
  if (drift.drifted) {
    checks.push({
      id: 'version_drift',
      status: 'warn',
      detail: `Running process loaded v${drift.loaded_version} while disk is v${drift.disk_version}; restart/reload host MCP or daemon.`,
    });
  }

  // 9. Optional host-local custom health probes (already executed concurrently above)
  for (const res of customResults) checks.push(res);

  const overall = checks.some((c) => c.status === 'fail')
    ? 'unhealthy'
    : (checks.some((c) => c.status === 'warn') ? 'degraded' : 'healthy');

  return {
    checked_at: new Date().toISOString(),
    overall,
    pass_count: checks.filter((c) => c.status === 'pass').length,
    total_checks: checks.length,
    checks,
  };
}
