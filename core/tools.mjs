import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { findOnPath, nowIso, REPO_ROOT, resolveRuntimeConfig, safeJsonParse, sha256Hex } from './config.mjs';
import { probeSandbox } from './sandbox.mjs';

const execFileAsync = promisify(execFile);
const ULTRA_BURN_CACHE = new Map();
const ULTRA_BURN_INFLIGHT = new Map();
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const OAUTH_PROXY_KEY_RE = /(?:antigravity|agy|claude[-_ ]?oauth|codex[-_ ]?oauth|chatgpt[-_ ]?oauth|google[-_ ]?oauth|consumer[-_ ]?oauth|refresh[_-]?token|oauth[_-]?token)/i;

const DEFAULT_LICENSE_DENYLIST = ['GPL-2.0', 'GPL-3.0', 'AGPL-3.0', 'LGPL-2.1', 'LGPL-3.0', 'SSPL-1.0', 'BUSL-1.1', 'EPL-2.0', 'COMMONS-CLAUSE'];

function sleepSyncMs(ms) {
  try { Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms)); } catch { /* fallback no-op */ }
}

// M-03: Serialize overlay mutations via OS-kernel-enforced SQLite BEGIN IMMEDIATE mutex (auto-released by OS on process crash; zero stale-lock races!)
function withOverlayLock(lockPath, fn, { timeoutMs = 2500 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const lockDbPath = lockPath.endsWith('.db') ? lockPath : `${lockPath}.db`;
  const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 2500);
  const lockDb = new DatabaseSync(lockDbPath);
  try {
    let initialized = false;
    let locked = false;
    while (!locked) {
      try {
        if (!initialized) {
          lockDb.exec('PRAGMA busy_timeout = 50;');
          lockDb.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;');
          initialized = true;
        }
        lockDb.exec('BEGIN IMMEDIATE');
        locked = true;
      } catch (err) {
        const msg = String(err?.message || err || '');
        const code = String(err?.errstr || err?.code || '');
        if (!/locked|busy/i.test(`${msg} ${code}`)) throw err;
        if (Date.now() >= deadline) throw new Error(`Timed out acquiring tools overlay lock: ${lockDbPath}`);
        sleepSyncMs(15);
      }
    }
    try {
      lockDb.exec('CREATE TABLE IF NOT EXISTS lock_meta (id INTEGER PRIMARY KEY CHECK(id = 1), pid INTEGER, ts TEXT)');
      lockDb.prepare('INSERT INTO lock_meta (id, pid, ts) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET pid = excluded.pid, ts = excluded.ts')
        .run(process.pid, nowIso());
      const res = fn();
      lockDb.exec('COMMIT');
      return res;
    } catch (err) {
      try { lockDb.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    try { lockDb.close(); } catch { /* ignore */ }
  }
}

function readValidOverlayFile(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, valid: false };
  try {
    const parsed = safeJsonParse(fs.readFileSync(filePath, 'utf8'), null);
    const validDisabled = Array.isArray(parsed?.disabled)
      && parsed.disabled.every((item) => typeof item === 'string' && item.trim().length > 0);
    const validGen = parsed?.generation === undefined
      || (typeof parsed.generation === 'number' && Number.isInteger(parsed.generation) && parsed.generation >= 0);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !validDisabled || !validGen) {
      return { exists: true, valid: false, error: 'Malformed tools-overlay.json (expected object with non-empty string disabled array)' };
    }
    return {
      exists: true,
      valid: true,
      disabled: [...new Set(parsed.disabled.map((s) => s.trim()))].sort(),
      generation: parsed.generation ?? 0,
    };
  } catch (err) {
    return { exists: true, valid: false, error: `Unreadable overlay: ${err.message}` };
  }
}

function loadToolsOverlay(cfg = resolveRuntimeConfig()) {
  const dataDir = cfg?.dataDir || resolveRuntimeConfig().dataDir;
  const overlayPath = path.join(dataDir, 'tools-overlay.json');
  const lastGoodPath = path.join(dataDir, 'tools-overlay.last-good.json');
  const primary = readValidOverlayFile(overlayPath);
  if (!primary.exists) {
    return { path: overlayPath, disabled: [], generation: 0, corrupt: false, fail_closed: false };
  }
  if (primary.valid) {
    return { path: overlayPath, disabled: primary.disabled, generation: primary.generation, corrupt: false, fail_closed: false };
  }
  // M-04: Never fail-open on corrupt overlay — enforce last-known-good disabled set if available, else fail closed!
  const backup = readValidOverlayFile(lastGoodPath);
  if (backup.valid) {
    return {
      path: overlayPath, disabled: backup.disabled, generation: backup.generation,
      corrupt: true, fail_closed: false, fallback: 'last_good', error: primary.error,
    };
  }
  return {
    path: overlayPath, disabled: [], generation: 0,
    corrupt: true, fail_closed: true, fallback: 'fail_closed', error: primary.error,
  };
}

export function setToolSlotEnabled(toolName, enabled, cfg = resolveRuntimeConfig(), manifestPath = path.join(REPO_ROOT, 'tools.json'), lockOpts = {}) {
  const rawManifest = safeJsonParse(fs.readFileSync(manifestPath, 'utf8'), null);
  const exists = rawManifest?.tools?.some((t) => t.name === toolName);
  if (!exists) throw new Error(`Unknown tool slot in tools.json: "${toolName}"`);
  const dataDir = cfg?.dataDir || resolveRuntimeConfig().dataDir;
  const lockPath = path.join(dataDir, 'tools-overlay.lock');
  return withOverlayLock(lockPath, () => {
    const cur = loadToolsOverlay(cfg);
    if (cur.corrupt) {
      throw new Error(`Refusing to overwrite corrupt tools-overlay.json (${cur.error}); repair or remove "${cur.path}" first`);
    }
    const set = new Set(cur.disabled);
    const wasEnabled = !set.has(toolName);
    if (wasEnabled === Boolean(enabled)) {
      return { ok: true, changed: false, tool: toolName, enabled: Boolean(enabled), overlay_path: cur.path, generation: cur.generation, disabled: [...set].sort() };
    }
    if (enabled) set.delete(toolName);
    else set.add(toolName);
    const next = { schema_version: 1, generation: cur.generation + 1, updated_at: nowIso(), disabled: [...set].sort() };
    fs.mkdirSync(path.dirname(cur.path), { recursive: true });
    const serialized = `${JSON.stringify(next, null, 2)}\n`;
    const tmp = `${cur.path}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, serialized, 'utf8');
    fs.renameSync(tmp, cur.path);
    const lastGoodPath = path.join(dataDir, 'tools-overlay.last-good.json');
    try {
      const tmpGood = `${lastGoodPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpGood, serialized, 'utf8');
      fs.renameSync(tmpGood, lastGoodPath);
    } catch { /* non-fatal backup write */ }
    let changelogWarning = null;
    try {
      const statusDir = cfg?.statusDir || path.join(dataDir, 'status');
      fs.mkdirSync(statusDir, { recursive: true });
      const entry = { ts: next.updated_at, generation: next.generation, action: enabled ? 'enable' : 'disable', tool: toolName };
      fs.appendFileSync(path.join(statusDir, 'tools-changelog.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (err) {
      changelogWarning = `Failed to append tools-changelog.jsonl: ${err.message}`;
    }
    return {
      ok: true, changed: true, tool: toolName, enabled: Boolean(enabled),
      overlay_path: cur.path, generation: next.generation, disabled: next.disabled,
      ...(changelogWarning ? { changelog_warning: changelogWarning } : {}),
    };
  }, lockOpts);
}

function loadToolsManifest(manifestPath = path.join(REPO_ROOT, 'tools.json'), cfg = resolveRuntimeConfig(), env = process.env) {
  const rawText = fs.readFileSync(manifestPath, 'utf8');
  const parsed = safeJsonParse(rawText, null);
  if (!parsed || !Array.isArray(parsed.tools)) throw new Error(`Invalid tools manifest: ${manifestPath}`);
  const overlay = loadToolsOverlay(cfg);
  const envDisabled = new Set(String(env.COLLAB_HUB_DISABLE_TOOLS || '').split(',').map((s) => s.trim()).filter(Boolean));
  const overlayDisabled = new Set(overlay.disabled);
  const rawDeny = Array.isArray(parsed.license_denylist) ? parsed.license_denylist : [];
  return {
    schema_version: parsed.schema_version || 1,
    manifest_sha256: sha256Hex(rawText),
    observed_generation: overlay.generation,
    overlay_corrupt: overlay.corrupt,
    overlay_fail_closed: Boolean(overlay.fail_closed),
    overlay_fallback: overlay.fallback || null,
    overlay_error: overlay.error || null,
    license_denylist: [...new Set([...DEFAULT_LICENSE_DENYLIST, ...rawDeny])],
    tools: parsed.tools.map((t) => {
      const byOverlay = overlay.fail_closed || overlayDisabled.has(t.name);
      return {
        ...t,
        kind: t.kind || 'binary',
        enabled: t.enabled !== false && !envDisabled.has(t.name) && !byOverlay,
        disabled_by_env: envDisabled.has(t.name),
        disabled_by_overlay: byOverlay,
      };
    }),
  };
}

export function isToolEnabled(name, cfg = resolveRuntimeConfig(), env = process.env) {
  try {
    const manifest = loadToolsManifest(path.join(REPO_ROOT, 'tools.json'), cfg, env);
    const tool = manifest.tools.find((t) => t.name === name);
    if (!tool) {
      const envDisabled = new Set(String(env.COLLAB_HUB_DISABLE_TOOLS || '').split(',').map((s) => s.trim()).filter(Boolean));
      const ov = loadToolsOverlay(cfg);
      if (ov.fail_closed) return false;
      return !envDisabled.has(name) && !ov.disabled.includes(name);
    }
    return Boolean(tool.enabled);
  } catch {
    return false;
  }
}

function readTextSafe(filePath) {
  try { return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : ''; } catch { return ''; }
}

export function hasGeminiExtension(home, name) {
  const dir = path.join(home, '.gemini', 'extensions', name);
  return fs.existsSync(path.join(dir, 'gemini-extension.json')) || fs.existsSync(path.join(dir, '.gemini-extension-install.json'));
}

function detectHostPlugin(pluginId, home = os.homedir()) {
  const needle = String(pluginId || '').trim().toLowerCase();
  if (!needle) return { found: false, hosts: [] };
  const baseName = needle.split('@')[0];
  const hosts = [];
  const claudeInstalled = safeJsonParse(readTextSafe(path.join(home, '.claude', 'plugins', 'installed_plugins.json')), null);
  const claudeSettings = safeJsonParse(readTextSafe(path.join(home, '.claude', 'settings.json')), null);
  const claudeKeys = [
    ...Object.keys(claudeInstalled?.plugins || {}),
    ...Object.keys(claudeSettings?.enabledPlugins || {}).filter((k) => claudeSettings.enabledPlugins[k]),
  ].map((k) => k.toLowerCase());
  if (claudeKeys.some((k) => k === needle || k.startsWith(`${baseName}@`))) hosts.push('claude');

  const toml = readTextSafe(path.join(home, '.codex', 'config.toml')).toLowerCase();
  if (toml.includes(`[plugins."${needle}"]`) || toml.includes(`[plugins."${baseName}@`)) hosts.push('codex');
  if (hasGeminiExtension(home, baseName)) hosts.push('gemini');
  if (fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', baseName))) hosts.push('antigravity');
  return { found: hosts.length > 0, hosts };
}

function resolveToolBinary(tool, cfg = resolveRuntimeConfig(), env = process.env) {
  const overrideKey = `COLLAB_HUB_TOOL_${tool.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_BIN`;
  if (env[overrideKey] && fs.existsSync(env[overrideKey])) return env[overrideKey];
  const exe = process.platform === 'win32' && !path.extname(tool.binary) ? `${tool.binary}.exe` : tool.binary;
  for (const loc of (tool.search || ['app_bin', 'path'])) {
    if (loc === 'app_bin' && cfg?.appRoot) {
      const p = path.join(cfg.appRoot, 'bin', exe);
      if (fs.existsSync(p)) return p;
    } else if (loc.startsWith('sibling:') && cfg?.appRoot) {
      const rel = loc.slice('sibling:'.length);
      const p = path.resolve(cfg.appRoot, '..', rel, exe);
      if (fs.existsSync(p)) return p;
    } else if (loc === 'path') {
      const found = findOnPath([tool.binary], env);
      if (found) {
        if (tool.name === 'sem') {
          try {
            const ver = execFileSync(found, ['--version'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
            if (/gnu\s+parallel/i.test(String(ver || ''))) continue;
          } catch { continue; }
        } else if (tool.name === 'weave') {
          // Debian's unrelated TeX Live WEAVE shares the executable name.
          // Only reject that known collision; keep genuine probe errors visible to verifyTools.
          try {
            const ver = execFileSync(found, ['--version'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
            if (/^WEAVE\s+\S+\s+\(TeX Live\b/im.test(ver)) continue;
          } catch { /* do not mask broken installations */ }
        }
        return found;
      }
    }
  }
  return null;
}

export function assertMagpieOAuthClean(configPaths = null, env = process.env) {
  const candidates = Array.isArray(configPaths) ? configPaths : [
    env.MAGPIE_CONFIG,
    path.join(os.homedir(), '.magpie', 'config.json'),
    path.join(os.homedir(), '.magpie', 'config.yaml'),
    path.join(os.homedir(), '.config', 'magpie', 'config.json'),
    path.join(os.homedir(), '.config', 'magpie', 'config.yaml'),
  ].filter(Boolean);
  const violations = [];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8');
    if (OAUTH_PROXY_KEY_RE.test(raw)) {
      violations.push({ file, reason: 'Consumer OAuth / OAuth refresh token pattern detected in Magpie config (forbidden by policy)' });
    }
  }
  return { ok: violations.length === 0, checked: candidates.filter((f) => fs.existsSync(f)).length, violations };
}

function isDeniedLicense(spdx, denylist) {
  const upper = String(spdx || '').toUpperCase();
  return denylist.some((d) => upper.includes(String(d).toUpperCase()));
}

export function verifyTools({
  manifestPath = path.join(REPO_ROOT, 'tools.json'),
  cfg = resolveRuntimeConfig(),
  writeStatus = true,
  magpieConfigPaths = null,
} = {}) {
  const manifest = loadToolsManifest(manifestPath, cfg);
  const results = [];
  let coreFailures = 0;
  let licenseViolations = 0;

  for (const tool of manifest.tools) {
    const licBad = !tool.license || isDeniedLicense(tool.license, manifest.license_denylist);
    if (licBad) licenseViolations += 1;
    if (!tool.enabled) {
      results.push({ name: tool.name, role: tool.role, kind: tool.kind, enabled: false, status: 'detached', license: tool.license, upstream: tool.upstream, ok: !licBad });
      continue;
    }
    if (tool.kind === 'host_plugin') {
      const det = detectHostPlugin(tool.plugin_id || tool.name);
      const ok = (det.found || tool.role !== 'core') && !licBad;
      if (!ok && tool.role === 'core') coreFailures += 1;
      results.push({ name: tool.name, role: tool.role, kind: tool.kind, enabled: true, status: det.found ? 'verified' : 'missing', hosts: det.hosts, version_expected: tool.version, license: tool.license, license_ok: !licBad, upstream: tool.upstream, ok });
      continue;
    }
    const binPath = resolveToolBinary(tool, cfg) || (tool.kind === 'npm_cli' && tool.name === 'cc-safety-net' ? findOnPath(['ccsn'], process.env) : null);
    if (!binPath) {
      if (tool.kind === 'npm_cli' && tool.name === 'cc-safety-net' && fs.existsSync(path.join(os.homedir(), '.cc-safety-net'))) {
        results.push({ name: tool.name, role: tool.role, kind: tool.kind, enabled: true, status: 'verified', version_expected: tool.version, version_detected: 'npx-configured', license: tool.license, license_ok: !licBad, upstream: tool.upstream, ok: !licBad });
        continue;
      }
      if (tool.role === 'core') coreFailures += 1;
      results.push({ name: tool.name, role: tool.role, kind: tool.kind, enabled: true, status: 'missing', version_expected: tool.version, license: tool.license, upstream: tool.upstream, ok: tool.role !== 'core' && !licBad });
      continue;
    }
    const actualSha = tool.kind === 'binary' ? sha256Hex(fs.readFileSync(binPath)) : null;
    const expectedSha = tool.kind === 'binary' ? (process.platform === 'win32' ? tool.sha256_win32 : (tool.sha256_linux || null)) : null;
    const shaMatch = expectedSha ? actualSha === expectedSha.toLowerCase() : null;
    let detectedVersion = '';
    let execOk = false;
    try {
      const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binPath);
      const runExe = isWinCmd ? (process.env.ComSpec || 'cmd.exe') : binPath;
      const runArgs = isWinCmd ? ['/d', '/s', '/c', binPath, ...(tool.version_args || ['--version'])] : (tool.version_args || ['--version']);
      const probeEnv = { ...process.env };
      if ((tool.binary === 'codync-host' || tool.name === 'codync') && !probeEnv.CODYNC_HOME) {
        // Codync v2.57.2 checks CODYNC_HOME first (avoiding dirs::home_dir() failure in restricted Windows sandboxes)
        probeEnv.CODYNC_HOME = probeEnv.USERPROFILE || probeEnv.HOME || os.tmpdir();
      }
      const out = execFileSync(runExe, runArgs, { encoding: 'utf8', timeout: 5000, windowsHide: true, env: probeEnv });
      detectedVersion = String(out || '').trim().split(/\r?\n/)[0].slice(0, 160);
      execOk = true;
    } catch (err) {
      detectedVersion = String(err.stderr || err.stdout || err.message || '').trim().split(/\r?\n/)[0].slice(0, 160);
    }
    const ok = execOk && !licBad && (shaMatch !== false);
    if (!ok && tool.role === 'core') coreFailures += 1;
    results.push({
      name: tool.name, role: tool.role, kind: tool.kind, enabled: true, status: ok ? 'verified' : 'failed',
      path: binPath, version_expected: tool.version, version_detected: detectedVersion,
      sha256: actualSha, sha256_match: shaMatch, license: tool.license, license_ok: !licBad,
      upstream: tool.upstream, ok,
    });
  }

  const magpieOAuth = assertMagpieOAuthClean(magpieConfigPaths);
  const report = {
    verified_at: nowIso(),
    manifest_sha256: manifest.manifest_sha256,
    observed_generation: manifest.observed_generation,
    ...(manifest.overlay_corrupt ? { overlay_corrupt: true, overlay_error: manifest.overlay_error } : {}),
    ok: coreFailures === 0 && licenseViolations === 0 && magpieOAuth.ok && !manifest.overlay_corrupt,
    core_failures: coreFailures,
    license_violations: licenseViolations,
    magpie_oauth_guard: magpieOAuth,
    summary: {
      total: results.length,
      verified: results.filter((r) => r.status === 'verified').length,
      missing: results.filter((r) => r.status === 'missing').length,
      detached: results.filter((r) => r.status === 'detached').length,
    },
    tools: results,
  };

  if (writeStatus) {
    try {
      fs.mkdirSync(cfg.statusDir, { recursive: true });
      fs.writeFileSync(path.join(cfg.statusDir, 'tools-status.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch { /* non-fatal status receipt write */ }
  }
  return report;
}

export function probeLocalSurfaces(cfg = resolveRuntimeConfig(), env = process.env) {
  const siblingExe = (rel, name) => {
    const exe = process.platform === 'win32' && !path.extname(name) ? `${name}.exe` : name;
    const p = path.resolve(cfg.appRoot, '..', rel, exe);
    return fs.existsSync(p) ? p : null;
  };
  const overlay = loadToolsOverlay(cfg);
  const disabled = new Set([
    ...String(env.COLLAB_HUB_DISABLE_TOOLS || '').split(',').map((s) => s.trim()).filter(Boolean),
    ...overlay.disabled,
  ]);
  const home = os.homedir();
  const pluginState = (name, check) => ((overlay.fail_closed || disabled.has(name)) ? 'detached' : (check() ? 'ready' : 'unavailable'));
  return {
    cua_driver: env.CUA_DRIVER_DISABLED === '1' ? 'detached' : (siblingExe('CuaDriver/bin', 'cua-driver') || findOnPath(['cua-driver'], env) ? 'ready' : 'unavailable'),
    ego_browser: env.EGO_LITE_DISABLED === '1' ? 'detached' : (findOnPath(['ego-browser'], env) || fs.existsSync(path.join(home, '.local', 'share', 'ego', 'active_version_dir', process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser')) ? 'ready' : 'unavailable'),
    web_search_crawl: findOnPath(['wsc', 'agent-reach', 'opencli'], env) ? 'ready' : 'unavailable',
    write_hub: findOnPath(['wh'], env) || siblingExe('WriteHub/bin', 'wh.cmd') ? 'ready' : 'unavailable',
    ultra_toolkit: ['gemini', 'colabllm', 'notebooklm', 'gflow'].filter((t) => Boolean(findOnPath([t], env))),
    oss_plugins: {
      cc_safety_net: pluginState('cc-safety-net', () => Boolean(findOnPath(['cc-safety-net', 'ccsn'], env) || fs.existsSync(path.join(home, '.cc-safety-net')))),
      codex_plugin_cc: pluginState('codex-plugin-cc', () => detectHostPlugin('codex@openai-codex', home).found),
      deliberation: pluginState('deliberation', () => detectHostPlugin('deliberation', home).found),
      codync: pluginState('codync', () => Boolean(findOnPath(['codync-host'], env) || siblingExe('Codync/app/resources', 'codync-host') || siblingExe('CollabHub/bin', 'codync-host'))),
      jules_extension: pluginState('jules', () => hasGeminiExtension(home, 'gemini-cli-jules')),
    },
  };
}

export function getToolPath(name, cfg = resolveRuntimeConfig()) {
  const manifest = loadToolsManifest(path.join(REPO_ROOT, 'tools.json'), cfg);
  const tool = manifest.tools.find((t) => t.name === name);
  if (!tool || !tool.enabled) return null;
  return resolveToolBinary(tool, cfg);
}

function parseUltraBurnOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return { available: true, status: 'unknown', detail: 'ultra-burn-advisor returned empty output' };
  const parsed = safeJsonParse(trimmed, null);
  if (parsed && typeof parsed === 'object') {
    const st = typeof parsed.status === 'string' && parsed.status.trim() ? parsed.status.trim() : 'unknown';
    return { available: true, ...parsed, status: st };
  }
  return { available: true, status: 'unknown', detail: trimmed.slice(0, 180) };
}

function probeUltraBurn(cfg = resolveRuntimeConfig()) {
  if (!cfg?.appRoot) return { available: false, status: 'not_installed' };
  const advisor = path.join(cfg.appRoot, 'local', 'ultra-burn-advisor.mjs');
  if (!fs.existsSync(advisor)) return { available: false, status: 'not_installed' };
  try {
    // Always pass --no-live so probe NEVER calls back into :5290 HTTP server (prevents self-deadlock)
    const out = execFileSync(process.execPath, [advisor, '--probe', '--no-live'], { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    return parseUltraBurnOutput(out);
  } catch (err) {
    return { available: true, status: 'error', detail: String(err.message || err).slice(0, 140) };
  }
}

export async function probeUltraBurnAsync(cfg = resolveRuntimeConfig(), { ttlMs = 60000, failTtlMs = 15000 } = {}) {
  if (!cfg?.appRoot) return { available: false, status: 'not_installed' };
  const advisor = path.join(cfg.appRoot, 'local', 'ultra-burn-advisor.mjs');
  if (!fs.existsSync(advisor)) return { available: false, status: 'not_installed' };
  const cached = ULTRA_BURN_CACHE.get(advisor);
  if (cached) {
    const budget = cached.ok ? ttlMs : failTtlMs;
    if ((Date.now() - cached.ts) < budget) return cached.res;
  }
  if (ULTRA_BURN_INFLIGHT.has(advisor)) return ULTRA_BURN_INFLIGHT.get(advisor);
  const p = (async () => {
    try {
      const { stdout } = await execFileAsync(process.execPath, [advisor, '--probe', '--no-live'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      const res = parseUltraBurnOutput(stdout);
      ULTRA_BURN_CACHE.set(advisor, { ts: Date.now(), ok: res.status === 'pass' || res.status === 'ok', res });
      return res;
    } catch (err) {
      const res = { available: true, status: 'error', detail: String(err.message || err).slice(0, 140) };
      ULTRA_BURN_CACHE.set(advisor, { ts: Date.now(), ok: false, res });
      return res;
    } finally {
      ULTRA_BURN_INFLIGHT.delete(advisor);
    }
  })();
  ULTRA_BURN_INFLIGHT.set(advisor, p);
  return p;
}

export function runFleetDoctor(cfg = resolveRuntimeConfig(), env = process.env) {
  const home = os.homedir();
  const claudeTxt = readTextSafe(path.join(home, '.claude', 'settings.json'));
  const claudeJsonTxt = readTextSafe(path.join(home, '.claude.json'));
  const codexCfg = readTextSafe(path.join(home, '.codex', 'config.toml'));
  const codexHooks = readTextSafe(path.join(home, '.codex', 'hooks.json'));
  const geminiCfg = readTextSafe(path.join(home, '.gemini', 'settings.json'));
  const agyHooks = readTextSafe(path.join(home, '.gemini', 'config', 'plugins', 'collab-hub-default', 'hooks.json'));
  const codexPlugInstalled = detectHostPlugin('collab-hub', home).hosts.includes('codex');

  const hosts = {
    claude: {
      cli: Boolean(findOnPath(['claude'], env)),
      mcp: claudeTxt.includes('collab-hub') || claudeJsonTxt.includes('collab-hub') || detectHostPlugin('collab-hub', home).hosts.includes('claude'),
      hooks_prompt_route: claudeTxt.includes('prompt-route'),
      hooks_stop: claudeTxt.includes('hook stop'),
      codex_plugin: detectHostPlugin('codex@openai-codex', home).found,
      deliberation: detectHostPlugin('deliberation', home).found,
    },
    codex: {
      cli: Boolean(findOnPath(['codex'], env)),
      mcp: /\[mcp_servers\.(?:"collab-hub"|collab-hub)\]/.test(codexCfg) || codexPlugInstalled,
      hooks_prompt_route: codexHooks.includes('prompt-route'),
      hooks_stop: codexHooks.includes('hook stop'),
      plugin_installed: codexPlugInstalled,
    },
    gemini: {
      cli: Boolean(findOnPath(['gemini'], env)),
      extension_linked: hasGeminiExtension(home, 'collab-hub'),
      jules_extension: hasGeminiExtension(home, 'gemini-cli-jules'),
      hooks_configured: geminiCfg.includes('collab-hub') && (geminiCfg.includes('prompt-route') || geminiCfg.includes('BeforeAgent')),
      hooks_stop: geminiCfg.includes('collab-hub') && (geminiCfg.includes('hook stop') || geminiCfg.includes('AfterAgent')),
    },
    antigravity: {
      cli: Boolean(findOnPath(['agy'], env) || (env.LOCALAPPDATA && fs.existsSync(path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')))),
      hooks_prompt_route: agyHooks.includes('PreInvocation') || agyHooks.includes('pre-invocation') || agyHooks.includes('prompt-route'),
      hooks_stop: agyHooks.includes('hook stop'),
    },
    dsh: {
      baton_configured: Boolean(cfg.integrations?.batonLauncher && fs.existsSync(cfg.integrations.batonLauncher)),
    },
  };

  const cloud_lanes = {
    'codex-cloud': { cli: Boolean(findOnPath(['codex'], env)), env_configured: Boolean(cfg.integrations?.codexCloudEnvId || env.COLLAB_HUB_CODEX_CLOUD_ENV) },
    jules: { cli: Boolean(findOnPath(['jules'], env)), gemini_extension: hosts.gemini.jules_extension },
    muse: { tailnet_configured: Boolean(cfg.integrations?.museOperatorClient && cfg.integrations?.musePublisherSocket) },
    dots: { gh_cli: Boolean(findOnPath(['gh'], env)), tier2_gated: true },
  };

  const surfaces = probeLocalSurfaces(cfg, env);
  const toolsReport = verifyTools({ cfg, writeStatus: false });
  const sandbox = probeSandbox(cfg, env, { skipWsl: true });
  const ultraBurn = probeUltraBurn(cfg);
  return {
    checked_at: nowIso(),
    hosts,
    cloud_lanes,
    oss_plugins: surfaces.oss_plugins,
    local_surfaces: surfaces,
    ...(ultraBurn.available ? { ultra_burn: ultraBurn } : {}),
    sandbox,
    tools_ok: toolsReport.ok,
    tools_summary: toolsReport.summary,
  };
}
