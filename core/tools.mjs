import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findOnPath, nowIso, REPO_ROOT, resolveRuntimeConfig, safeJsonParse, sha256Hex } from './config.mjs';
import { probeSandbox } from './sandbox.mjs';

const OAUTH_PROXY_KEY_RE = /(?:antigravity|agy|claude[-_ ]?oauth|codex[-_ ]?oauth|chatgpt[-_ ]?oauth|google[-_ ]?oauth|consumer[-_ ]?oauth|refresh[_-]?token|oauth[_-]?token)/i;

const DEFAULT_LICENSE_DENYLIST = ['GPL-2.0', 'GPL-3.0', 'AGPL-3.0', 'LGPL-2.1', 'LGPL-3.0', 'SSPL-1.0', 'BUSL-1.1', 'EPL-2.0', 'COMMONS-CLAUSE'];

function loadToolsManifest(manifestPath = path.join(REPO_ROOT, 'tools.json')) {
  const parsed = safeJsonParse(fs.readFileSync(manifestPath, 'utf8'), null);
  if (!parsed || !Array.isArray(parsed.tools)) throw new Error(`Invalid tools manifest: ${manifestPath}`);
  const disabled = new Set(String(process.env.COLLAB_HUB_DISABLE_TOOLS || '').split(',').map((s) => s.trim()).filter(Boolean));
  const rawDeny = Array.isArray(parsed.license_denylist) ? parsed.license_denylist : [];
  return {
    schema_version: parsed.schema_version || 1,
    license_denylist: [...new Set([...DEFAULT_LICENSE_DENYLIST, ...rawDeny])],
    tools: parsed.tools.map((t) => ({
      ...t,
      kind: t.kind || 'binary',
      enabled: t.enabled !== false && !disabled.has(t.name),
      disabled_by_env: disabled.has(t.name),
    })),
  };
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
    if (loc === 'app_bin') {
      const p = path.join(cfg.appRoot, 'bin', exe);
      if (fs.existsSync(p)) return p;
    } else if (loc.startsWith('sibling:')) {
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
  const manifest = loadToolsManifest(manifestPath);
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
      const out = execFileSync(runExe, runArgs, { encoding: 'utf8', timeout: 5000, windowsHide: true });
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
    ok: coreFailures === 0 && licenseViolations === 0 && magpieOAuth.ok,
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
  const disabled = new Set(String(env.COLLAB_HUB_DISABLE_TOOLS || '').split(',').map((s) => s.trim()).filter(Boolean));
  const home = os.homedir();
  const pluginState = (name, check) => (disabled.has(name) ? 'detached' : (check() ? 'ready' : 'unavailable'));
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
  const manifest = loadToolsManifest();
  const tool = manifest.tools.find((t) => t.name === name);
  if (!tool || !tool.enabled) return null;
  return resolveToolBinary(tool, cfg);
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
      hooks_prompt_route: agyHooks.includes('prompt-route'),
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
  return {
    checked_at: nowIso(),
    hosts,
    cloud_lanes,
    oss_plugins: surfaces.oss_plugins,
    local_surfaces: surfaces,
    sandbox,
    tools_ok: toolsReport.ok,
    tools_summary: toolsReport.summary,
  };
}
