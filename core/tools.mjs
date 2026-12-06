import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findOnPath, nowIso, REPO_ROOT, resolveRuntimeConfig, safeJsonParse, sha256Hex } from './config.mjs';

const OAUTH_PROXY_KEY_RE = /(?:antigravity|agy|claude[-_ ]?oauth|codex[-_ ]?oauth|chatgpt[-_ ]?oauth|google[-_ ]?oauth|consumer[-_ ]?oauth|refresh[_-]?token|oauth[_-]?token)/i;

function loadToolsManifest(manifestPath = path.join(REPO_ROOT, 'tools.json')) {
  const parsed = safeJsonParse(fs.readFileSync(manifestPath, 'utf8'), null);
  if (!parsed || !Array.isArray(parsed.tools)) throw new Error(`Invalid tools manifest: ${manifestPath}`);
  const disabled = new Set(String(process.env.COLLAB_HUB_DISABLE_TOOLS || '').split(',').map((s) => s.trim()).filter(Boolean));
  return {
    schema_version: parsed.schema_version || 1,
    license_denylist: Array.isArray(parsed.license_denylist) ? parsed.license_denylist : ['GPL-2.0', 'GPL-3.0', 'AGPL-3.0', 'LGPL-2.1', 'LGPL-3.0', 'SSPL-1.0', 'BUSL-1.1', 'EPL-2.0'],
    tools: parsed.tools.map((t) => ({
      ...t,
      enabled: t.enabled !== false && !disabled.has(t.name),
      disabled_by_env: disabled.has(t.name),
    })),
  };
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
      results.push({ name: tool.name, role: tool.role, enabled: false, status: 'detached', license: tool.license, upstream: tool.upstream, ok: !licBad });
      continue;
    }
    const binPath = resolveToolBinary(tool, cfg);
    if (!binPath) {
      if (tool.role === 'core') coreFailures += 1;
      results.push({ name: tool.name, role: tool.role, enabled: true, status: 'missing', version_expected: tool.version, license: tool.license, upstream: tool.upstream, ok: tool.role !== 'core' && !licBad });
      continue;
    }
    const actualSha = sha256Hex(fs.readFileSync(binPath));
    const expectedSha = process.platform === 'win32' ? tool.sha256_win32 : (tool.sha256_linux || null);
    const shaMatch = expectedSha ? actualSha === expectedSha.toLowerCase() : null;
    let detectedVersion = '';
    let execOk = false;
    try {
      const out = execFileSync(binPath, tool.version_args || ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      detectedVersion = String(out || '').trim().split(/\r?\n/)[0].slice(0, 160);
      execOk = true;
    } catch (err) {
      detectedVersion = String(err.stderr || err.stdout || err.message || '').trim().split(/\r?\n/)[0].slice(0, 160);
    }
    const ok = execOk && !licBad && (shaMatch !== false);
    if (!ok && tool.role === 'core') coreFailures += 1;
    results.push({
      name: tool.name, role: tool.role, enabled: true, status: ok ? 'verified' : 'failed',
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
  return {
    cua_driver: env.CUA_DRIVER_DISABLED === '1' ? 'detached' : (siblingExe('CuaDriver/bin', 'cua-driver') || findOnPath(['cua-driver'], env) ? 'ready' : 'unavailable'),
    ego_browser: env.EGO_LITE_DISABLED === '1' ? 'detached' : (findOnPath(['ego-browser'], env) || fs.existsSync(path.join(os.homedir(), '.local', 'share', 'ego', 'active_version_dir', process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser')) ? 'ready' : 'unavailable'),
    web_search_crawl: findOnPath(['wsc', 'agent-reach', 'opencli'], env) ? 'ready' : 'unavailable',
    write_hub: findOnPath(['wh'], env) || siblingExe('WriteHub/bin', 'wh.cmd') ? 'ready' : 'unavailable',
    ultra_toolkit: ['gemini', 'colabllm', 'notebooklm', 'gflow'].filter((t) => Boolean(findOnPath([t], env))),
  };
}

export function getToolPath(name, cfg = resolveRuntimeConfig()) {
  const manifest = loadToolsManifest();
  const tool = manifest.tools.find((t) => t.name === name);
  if (!tool || !tool.enabled) return null;
  return resolveToolBinary(tool, cfg);
}
