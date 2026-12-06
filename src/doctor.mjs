import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { APP_ROOT, DB_PATH, INTEGRATIONS, MAIL_PORT, WORKSPACE_ROOT, WORKTREE_DIR, checkVersionDrift } from './config.mjs';
import { getMemberStatuses, logEvent } from './db.mjs';
import { clampInt, nowIso } from './kernel/util.mjs';
import { probeMailHub } from './prober.mjs';
import { getCassStats, getToolkitStatus } from './toolkit.mjs';
import { listWorktrees } from './worktree.mjs';

const execFileAsync = promisify(execFile);
const CUSTOM_PROBE_TTL_MS = 30000;
const CUSTOM_PROBE_STALE_MS = 120000;
const customProbeCache = new Map();
const customProbeInFlight = new Map();

export function listWorkspaceProjects(workspaceRoot = WORKSPACE_ROOT) {
  if (!fs.existsSync(workspaceRoot)) return [];
  const hasGit = (dir) => { try { return fs.existsSync(path.join(dir, '.git')); } catch { return false; } };
  const projects = [];
  for (const e of fs.readdirSync(workspaceRoot, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const full = path.join(workspaceRoot, e.name);
    projects.push({ name: e.name, path: full, is_git: hasGit(full) });
  }
  projects.sort((a, b) => Number(b.is_git) - Number(a.is_git) || a.name.localeCompare(b.name));
  if (hasGit(workspaceRoot)) {
    const resolvedRoot = path.resolve(workspaceRoot);
    projects.unshift({ name: path.basename(resolvedRoot) || 'workspace', path: resolvedRoot, is_git: true });
  }
  return projects;
}

export function createHotBackup(db, { backupDir = path.join(APP_ROOT, 'backups'), keepLast = 10 } = {}) {
  fs.mkdirSync(backupDir, { recursive: true });
  const target = path.join(backupDir, `hub-snapshot-${nowIso().replace(/[:.]/g, '-')}.db`);
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}';`);
  const stat = fs.statSync(target);
  const snaps = fs.readdirSync(backupDir).filter((f) => /^hub-snapshot-.+\.db$/.test(f)).sort().reverse();
  const pruned = [];
  for (const old of snaps.slice(Math.max(1, keepLast))) {
    try { fs.unlinkSync(path.join(backupDir, old)); pruned.push(old); } catch { /* ignore locked old snap */ }
  }
  logEvent(db, { eventType: 'system.backup', actor: 'collab-hub', payload: { path: target, bytes: stat.size, pruned: pruned.length } });
  return { ok: true, backup_path: target, size_bytes: stat.size, retained: Math.min(snaps.length, keepLast), pruned };
}

function runSingleCustomProbe(probe) {
  const key = `${probe.id}:${probe.file}:${JSON.stringify(probe.args || [])}`;
  if (customProbeInFlight.has(key)) return customProbeInFlight.get(key);
  const p = execFileAsync(probe.file, Array.isArray(probe.args) ? probe.args.map(String) : [], {
    timeout: clampInt(probe.timeoutMs, 1000, 15000, 6000), windowsHide: true, maxBuffer: 256 * 1024,
  }).then(({ stdout }) => {
    const parsed = JSON.parse(String(stdout || '').trim() || '{}');
    const status = ['pass', 'warn', 'fail'].includes(parsed.status) ? parsed.status : (parsed.ok === false ? 'fail' : 'pass');
    const detail = typeof parsed.detail === 'string' && parsed.detail ? parsed.detail : JSON.stringify(parsed).slice(0, 200);
    const res = { id: probe.id, status, detail };
    customProbeCache.set(key, { value: res, at: Date.now() });
    return res;
  }).catch((err) => {
    const res = { id: probe.id, status: probe.required ? 'fail' : 'warn', detail: `${probe.label || probe.id} unavailable: ${err.message}` };
    customProbeCache.set(key, { value: res, at: Date.now() });
    return res;
  }).finally(() => { customProbeInFlight.delete(key); });
  customProbeInFlight.set(key, p);
  return p;
}

const withTimeout = (promise, ms, fallback) => {
  let timer = null;
  return Promise.race([
    promise.finally(() => { if (timer) clearTimeout(timer); }),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); }),
  ]);
};

export async function runSystemDoctor(db, { dbPath = DB_PATH, worktreeDir = WORKTREE_DIR, force = false, waitCustomMs = 1500 } = {}) {
  if (!db || db.isOpen === false) return;
  const checks = [];
  try {
    const res = db.prepare(force ? 'PRAGMA integrity_check;' : 'PRAGMA quick_check;').get();
    const val = force ? res?.integrity_check : res?.quick_check;
    const sizeBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    checks.push({ id: 'sqlite_integrity', status: val === 'ok' ? 'pass' : 'fail', detail: `integrity=${val}, size=${Math.round(sizeBytes / 1024)}KB` });
  } catch (err) { checks.push({ id: 'sqlite_integrity', status: 'fail', detail: err.message }); }

  const customProbes = (INTEGRATIONS.customHealthProbes || []).filter((p) => p && typeof p.id === 'string' && typeof p.file === 'string');
  const now = Date.now();
  const [mailCheck, cassCheck, ...customChecks] = await Promise.allSettled([
    withTimeout(probeMailHub({ force: true }), 2500, { ok: false, error: 'probe_timeout' }),
    withTimeout(getCassStats({ timeoutMs: 2500 }), 2800, { ok: false, detail: 'cass_timeout' }),
    ...customProbes.map(async (probe) => {
      const key = `${probe.id}:${probe.file}:${JSON.stringify(probe.args || [])}`;
      const cached = customProbeCache.get(key);
      if (!force && cached && (now - cached.at) < CUSTOM_PROBE_TTL_MS) return cached.value;
      if (!force && cached && (now - cached.at) < CUSTOM_PROBE_STALE_MS) { runSingleCustomProbe(probe).catch(() => null); return cached.value; }
      const running = runSingleCustomProbe(probe);
      return force ? running : withTimeout(running, Math.max(250, Number(waitCustomMs) || 1500), {
        id: probe.id, status: 'warn', detail: `${probe.label || probe.id} warming in background (SWR)`,
      });
    }),
  ]);
  if (!db || db.isOpen === false) return;

  const mail = mailCheck.status === 'fulfilled' ? mailCheck.value : { ok: false, error: String(mailCheck.reason) };
  const cass = cassCheck.status === 'fulfilled' ? cassCheck.value : { ok: false, detail: String(cassCheck.reason) };
  const mailRequired = MAIL_PORT !== 0 && Boolean(process.env.COLLAB_HUB_MAIL_PORT || process.env.COLLAB_HUB_MAIL_REQUIRED);
  const tk = getToolkitStatus();
  const missingTk = ['cass', 'ast_grep', 'beads', 'repomix', 'markitdown'].filter((k) => !tk[k]?.installed);
  const members = getMemberStatuses(db);
  const ready = members.filter((m) => ['online', 'idle'].includes(m.state));
  const cooled = members.filter((m) => m.in_cooldown || m.cli_in_cooldown);
  const probedCount = Number(db.prepare('SELECT COUNT(*) AS c FROM member_status').get()?.c || 0);
  const isFreshRoster = ready.length === 0 && (probedCount === 0 || !members.some((m) => ['offline', 'error'].includes(m.state)));
  const stuck = db.prepare("SELECT task_id, member, state FROM tasks WHERE state IN ('stalled', 'uncertain', 'needs_input')").all();
  const activeWts = listWorktrees(db, { state: 'active' });
  const missingWts = activeWts.filter((w) => !fs.existsSync(w.worktree_path));
  const hasProv = Boolean(tk.provenance?.components && Object.keys(tk.provenance.components).length >= 5);
  const drift = checkVersionDrift();

  checks.push(
    { id: 'agent_mail_hub', status: mail.ok ? 'pass' : (mailRequired ? 'fail' : 'warn'),
      detail: mail.ok ? `mcp-agent-mail v${mail.version} online (${mail.url})` : `optional companion unreachable (${mail.error || mail.status})` },
    { id: 'github_toolkit', status: missingTk.length === 0 ? 'pass' : 'warn',
      detail: missingTk.length === 0 ? 'All 5 GitHub tools installed & verified' : `Missing: ${missingTk.join(', ')}` },
    { id: 'cass_archive', status: cass.ok ? 'pass' : 'warn',
      detail: cass.ok ? `${cass.stats?.conversations ?? 0} conversations / ${cass.stats?.messages ?? 0} messages in local archive` : (cass.detail || 'Index not initialized yet') },
    { id: 'agent_roster', status: ready.length >= 2 ? 'pass' : ((ready.length >= 1 || isFreshRoster) ? 'warn' : 'fail'),
      detail: `${ready.length}/${members.length} ready (${ready.map((m) => m.member).join(', ') || (isFreshRoster ? 'fresh install - run probe or setup' : 'none')})${cooled.length ? `; cooldown: ${cooled.map((m) => m.member).join(',')}` : ''}` },
    { id: 'stuck_tasks', status: stuck.length === 0 ? 'pass' : 'warn',
      detail: stuck.length === 0 ? 'No stalled or uncertain tasks' : `${stuck.length} task(s) need attention: ${stuck.map((t) => `${t.task_id}(${t.state})`).join(', ')}` },
    { id: 'worktrees', status: missingWts.length === 0 ? 'pass' : 'warn',
      detail: missingWts.length === 0 ? `${activeWts.length} active worktree(s), all paths valid (${worktreeDir})` : `${missingWts.length} active worktree record(s) missing on disk` },
    { id: 'provenance', status: hasProv ? 'pass' : 'warn',
      detail: hasProv ? `${Object.keys(tk.provenance.components).length} upstream components tracked with SHA-256` : 'provenance.json incomplete' },
    ...(drift.drifted ? [{ id: 'version_drift', status: 'warn', detail: `Running process loaded v${drift.loaded_version} while disk is v${drift.disk_version}; restart/reload host MCP or daemon.` }] : []),
    ...customChecks.map((r, i) => (r.status === 'fulfilled' ? r.value : { id: customProbes[i].id, status: customProbes[i].required ? 'fail' : 'warn', detail: String(r.reason) })),
  );

  const overall = checks.some((c) => c.status === 'fail') ? 'unhealthy' : (checks.some((c) => c.status === 'warn') ? 'degraded' : 'healthy');
  return { checked_at: nowIso(), overall, pass_count: checks.filter((c) => c.status === 'pass').length, total_checks: checks.length, checks };
}
