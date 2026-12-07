import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findOnPath, makeError, REPO_ROOT, resolveRuntimeConfig, safeJsonParse, toWslPath } from './config.mjs';

export const SECRET_FILE_RE = /(?:^|\/)(?:\.env(?:\.|$)|id_rsa|id_ed25519|.*credentials.*|runtime\.json)|(?:\.pem|\.key|\.p12|\.pfx)$/i;
const DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/;
const WIN_SHORT_NAME_RE = /~[0-9]+(?:\.[^/]+)?$/;

const HOST_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'USERNAME', 'USERDOMAIN',
  'HOMEDRIVE', 'HOMEPATH', 'SystemRoot', 'windir', 'SystemDrive', 'COMSPEC', 'PATHEXT',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'APPDATA', 'LOCALAPPDATA',
  'LANG', 'LC_ALL', 'TZ', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'CLAUDE_CODE_GIT_BASH_PATH',
];

const ACCOUNT_ENV = {
  codex: ['CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  claude: ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT'],
  agy: [],
  codync: [],
};

const DEFAULT_POLICY = Object.freeze({
  schema_version: 1,
  readBoundary: 'workspace',
  privateTmp: true,
  protectedWritePrefixes: ['.claude', '.codex', '.gemini', '.git/hooks'],
  profiles: {
    review: { writeBoundary: 'none', network: 'deny', requireOsEnforcement: false },
    implement: { writeBoundary: 'workspace', network: 'allow', requireOsEnforcement: false },
    strict: { writeBoundary: 'workspace', network: 'deny', requireOsEnforcement: true },
  },
});

function loadSandboxPolicy(policyPath = path.join(REPO_ROOT, 'sandbox.json')) {
  try {
    const parsed = safeJsonParse(fs.readFileSync(policyPath, 'utf8'), null);
    if (parsed && typeof parsed === 'object') {
      return {
        ...DEFAULT_POLICY,
        ...parsed,
        protectedWritePrefixes: Array.isArray(parsed.protectedWritePrefixes) ? parsed.protectedWritePrefixes : DEFAULT_POLICY.protectedWritePrefixes,
        profiles: { ...DEFAULT_POLICY.profiles, ...(parsed.profiles || {}) },
      };
    }
  } catch { /* fall back to default policy */ }
  return DEFAULT_POLICY;
}

function lstatSafe(p) {
  try { return fs.lstatSync(p); } catch { return null; }
}

/**
 * Resolves symlinks including DANGLING symlinks so a link inside workspace pointing outside
 * can never bypass the workspace boundary.
 */
function resolveCanonicalPath(p, depth = 0) {
  if (depth > 16) throw makeError('SANDBOX_SYMLINK_LOOP', `Excessive symlink nesting: "${p}"`);
  const abs = path.resolve(p);
  const lst = lstatSafe(abs);
  if (lst?.isSymbolicLink()) {
    const linkTarget = fs.readlinkSync(abs);
    const next = path.isAbsolute(linkTarget) ? linkTarget : path.resolve(path.dirname(abs), linkTarget);
    return resolveCanonicalPath(next, depth + 1);
  }
  if (lst) return fs.realpathSync(abs);
  let cur = abs;
  const tail = [];
  while (!lstatSafe(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const baseCanon = resolveCanonicalPath(cur, depth + 1);
  return path.join(baseCanon, ...tail);
}

function isInsideRoot(rootCanon, targetCanon) {
  const norm = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const rel = path.relative(norm(rootCanon), norm(targetCanon));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function validateSandboxPath(targetPath, workspaceRoot, { mode = 'read', policy = loadSandboxPolicy() } = {}) {
  const raw = String(targetPath || '').trim();
  if (!raw || raw.includes('\0')) throw makeError('SANDBOX_PATH_INVALID', 'Empty or NUL-containing sandbox path');
  if (/^(?:\\\\|\/\/)/.test(raw)) throw makeError('SANDBOX_PATH_FORBIDDEN', `UNC or device path rejected: "${raw}"`);
  if (process.platform === 'win32') {
    if (DRIVE_RELATIVE_RE.test(raw)) throw makeError('SANDBOX_PATH_FORBIDDEN', `Windows drive-relative path rejected: "${raw}"`);
    const afterDrive = /^[a-zA-Z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
    if (afterDrive.includes(':')) throw makeError('SANDBOX_PATH_FORBIDDEN', `Windows Alternate Data Stream syntax rejected: "${raw}"`);
  }

  const rootCanon = resolveCanonicalPath(workspaceRoot);
  const resolved = path.isAbsolute(raw) ? raw : path.resolve(rootCanon, raw);
  const targetCanon = resolveCanonicalPath(resolved);
  if (!isInsideRoot(rootCanon, targetCanon)) {
    throw makeError('SANDBOX_PATH_ESCAPE', `Path "${raw}" escapes workspace boundary "${rootCanon}"`);
  }

  const relPosix = path.relative(rootCanon, targetCanon).replaceAll('\\', '/');
  if (SECRET_FILE_RE.test(relPosix)) {
    throw makeError('SANDBOX_SECRET_PROTECTED', `Access to secret-pattern path blocked: "${relPosix}"`);
  }
  if (mode === 'write') {
    const rawSegs = relPosix.split('/').filter(Boolean);
    if (process.platform === 'win32' && rawSegs.some((seg) => WIN_SHORT_NAME_RE.test(seg))) {
      throw makeError('SANDBOX_PATH_FORBIDDEN', `Windows 8.3 short-name write path rejected: "${relPosix}"`);
    }
    const normRel = rawSegs.map((seg) => (process.platform === 'win32' ? seg.replace(/[. ]+$/, '').toLowerCase() : seg)).join('/');
    for (const prefix of policy.protectedWritePrefixes || []) {
      const p = String(prefix).replaceAll('\\', '/').replace(/\/+$/, '');
      const cmpP = process.platform === 'win32' ? p.toLowerCase() : p;
      if (normRel === cmpP || normRel.startsWith(`${cmpP}/`)) {
        throw makeError('SANDBOX_WRITE_PROTECTED', `Write to protected agent/git path blocked: "${relPosix}"`);
      }
    }
  }
  return { ok: true, canonical: targetCanon, relative: relPosix };
}

const SRT_SAFE_ENV_KEYS = Object.freeze([
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'CLAUDE_CODE_GIT_BASH_PATH',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GOOGLE_CLOUD_PROJECT', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL',
  'TEMP', 'TMP', 'TMPDIR',
]);

export function pickSrtEnvOverlay(env = {}) {
  const out = {};
  for (const k of SRT_SAFE_ENV_KEYS) {
    if (env[k] !== undefined && env[k] !== '') out[k] = String(env[k]);
  }
  return out;
}

export function buildIsolatedEnv(protocol, scratchDir, env = process.env) {
  const out = {};
  for (const k of [...HOST_ENV_KEYS, ...(ACCOUNT_ENV[protocol] || [])]) {
    if (env[k] !== undefined) out[k] = env[k];
  }
  if (scratchDir) {
    out.TEMP = scratchDir;
    out.TMP = scratchDir;
    out.TMPDIR = scratchDir;
  }
  return out;
}

function findSrtWinExe(srtBin, cfg = null, env = process.env) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const candidates = [];
  if (cfg?.appRoot) candidates.push(path.join(cfg.appRoot, 'bin', 'srt-win.exe'));
  const onPath = findOnPath(['srt-win'], env);
  if (onPath) candidates.push(onPath);
  if (srtBin) {
    const dir = path.dirname(srtBin);
    candidates.push(path.join(dir, 'node_modules', '@anthropic-ai', 'sandbox-runtime', 'vendor', 'srt-win', arch, 'srt-win.exe'));
  }
  if (env.APPDATA) {
    candidates.push(path.join(env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'sandbox-runtime', 'vendor', 'srt-win', arch, 'srt-win.exe'));
  }
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function probeWindowsSrt(cfg = null, env = process.env) {
  if (process.platform !== 'win32') return { installed: false, os_enforced: false, status: 'non_windows' };
  const srtBin = findOnPath(['srt'], env);
  const srtWin = findSrtWinExe(srtBin, cfg, env);
  if (!srtBin && !srtWin) return { installed: false, os_enforced: false, status: 'not_installed', install_hint: 'npm install -g @anthropic-ai/sandbox-runtime' };
  if (!srtWin) return { installed: true, os_enforced: false, path: srtBin, status: 'missing_srt_win_binary' };
  try {
    const out = execFileSync(srtWin, ['status'], { encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const parsed = safeJsonParse(String(out || '').trim(), null);
    const provisioned = Boolean(parsed?.user?.user?.exists && parsed?.user?.cred_present);
    return {
      installed: true, os_enforced: provisioned, path: srtBin, srt_win: srtWin,
      sandbox_sid: parsed?.user?.marker_user_sid || parsed?.user?.user?.sid || null,
      seclogon: parsed?.user?.seclogon || 'unknown',
      status: provisioned ? 'os_enforced' : 'needs_uac_install',
      install_hint: provisioned ? null : 'npx @anthropic-ai/sandbox-runtime windows-install',
    };
  } catch (err) {
    const detail = String(err.stderr || err.stdout || err.message || '').trim().slice(0, 200);
    return { installed: true, os_enforced: false, path: srtBin, srt_win: srtWin, status: 'probe_error', detail, install_hint: 'npx @anthropic-ai/sandbox-runtime windows-install' };
  }
}

function probeWslSandbox(cfg = resolveRuntimeConfig(), { skipWsl = false } = {}) {
  if (process.platform !== 'win32') {
    const bwrap = findOnPath(['bwrap']);
    return { available: Boolean(bwrap), bwrap: Boolean(bwrap), unshare: Boolean(findOnPath(['unshare'])), os_enforced: Boolean(bwrap) };
  }
  const distro = cfg?.integrations?.wslDistro || 'Ubuntu-24.04';
  const user = cfg?.integrations?.wslUser || '';
  if (skipWsl) return { distro, user: user || null, bwrap: false, unshare: false, os_enforced: false, skipped: true };
  try {
    const wslArgs = ['-d', distro, ...(user ? ['-u', user] : []), '--exec', '/bin/sh', '-c', 'PATH="$HOME/.local/bin:$PATH"; command -v bwrap >/dev/null 2>&1 && echo BWRAP=1; /usr/bin/unshare -rm /bin/echo UNSHARE=1 2>/dev/null || true'];
    const out = execFileSync('wsl.exe', wslArgs, { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const bwrap = out.includes('BWRAP=1');
    const unshare = out.includes('UNSHARE=1');
    return { distro, user: user || null, bwrap, unshare, os_enforced: bwrap || unshare };
  } catch {
    return { distro, user: user || null, bwrap: false, unshare: false, os_enforced: false };
  }
}

export function probeSandbox(cfg = resolveRuntimeConfig(), env = process.env, opts = {}) {
  const policy = loadSandboxPolicy();
  const win = probeWindowsSrt(cfg, env);
  const wsl = probeWslSandbox(cfg, opts);
  const preferred = process.platform === 'win32'
    ? (win.os_enforced ? 'srt-win' : (wsl.bwrap ? 'wsl-bwrap' : (wsl.unshare ? 'wsl-unshare' : 'env-only')))
    : (wsl.bwrap ? 'bwrap' : (wsl.unshare ? 'unshare' : 'env-only'));
  return {
    mode: preferred === 'env-only' ? 'process_only' : 'os_enforced',
    preferred_backend: preferred,
    windows_srt: win,
    wsl,
    policy: { readBoundary: policy.readBoundary, privateTmp: policy.privateTmp, protectedWritePrefixes: policy.protectedWritePrefixes },
  };
}

export function buildWindowsSrtExecArgs({
  srtWinPath, commandArgs = [], denyRead = [], denyWrite = [], writeRoots = [],
  envOverlay = {}, writeRestricted = true, heldByPid = null,
} = {}) {
  if (!srtWinPath) throw makeError('SRT_WIN_NOT_FOUND', 'srt-win.exe path required');
  const args = ['exec', '--quiet'];
  if (writeRestricted) args.push('--write-restricted-token');
  if (heldByPid) args.push('--held-by', String(heldByPid));
  for (const r of writeRoots) args.push('--write-root', path.resolve(r));
  for (const p of denyRead) args.push('--deny-read', path.resolve(p));
  for (const p of denyWrite) args.push('--deny-write', path.resolve(p));
  for (const [k, v] of Object.entries(envOverlay || {})) {
    if (v !== undefined && v !== null) args.push('--env', `${k}=${String(v)}`);
  }
  args.push('--', ...commandArgs);
  return { exe: srtWinPath, args };
}

export function grantWindowsSrtWriteRoots({ srtWinPath, sandboxSid, writeRoots = [], denyWrite = [], holderPid = process.pid } = {}) {
  const roots = [...new Set(writeRoots.map((r) => path.resolve(r)))];
  if (!srtWinPath || !sandboxSid || !roots.length) return { ok: false, roots: [] };
  const payload = { write: roots, ...(denyWrite.length ? { denyWrite: denyWrite.map((p) => path.resolve(p)) } : {}) };
  execFileSync(srtWinPath, ['acl', 'grant', '--persistent', '--holder-pid', String(holderPid), '--sandbox-user-sid', String(sandboxSid)], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { ok: true, roots };
}

export function releaseWindowsSrtWriteRoots({ srtWinPath, forgetRoots = [] } = {}) {
  if (!srtWinPath) return;
  for (const r of forgetRoots) {
    try { execFileSync(srtWinPath, ['acl', 'forget', path.resolve(r)], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { /* best effort */ }
  }
}

export function buildNativeBwrapArgs({ workspaceDir, scratchDir = null, networkDeny = false, commandArgs = [] } = {}) {
  const work = path.resolve(workspaceDir || process.cwd());
  const scratch = scratchDir ? path.resolve(scratchDir) : null;
  const args = [
    '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    ...(networkDeny ? ['--unshare-net'] : []),
    '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--bind', work, work,
    ...(scratch && !isInsideRoot(work, scratch) ? ['--bind', scratch, scratch] : []),
    '--chdir', work, '--', ...commandArgs,
  ];
  return { exe: 'bwrap', args };
}

export function buildWslBwrapArgs({ distro = 'Ubuntu-24.04', user = '', workspaceDir, scratchDir = null, networkDeny = false, commandArgs = [] } = {}) {
  const wslWork = toWslPath(path.resolve(workspaceDir || process.cwd()));
  const wslScratch = scratchDir ? toWslPath(path.resolve(scratchDir)) : null;
  const args = [
    '-d', distro, ...(user ? ['-u', user] : []), '--exec', 'bwrap',
    '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    ...(networkDeny ? ['--unshare-net'] : []),
    '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--bind', wslWork, wslWork,
    ...(wslScratch && wslScratch !== wslWork ? ['--bind', wslScratch, wslScratch] : []),
    '--chdir', wslWork, '--', ...commandArgs,
  ];
  return { exe: 'wsl.exe', args };
}

export function prepareSandboxExecution({ profileName = 'implement', cwd = process.cwd(), scratchDir = os.tmpdir(), cfg = resolveRuntimeConfig(), probeResult = null } = {}) {
  const policy = loadSandboxPolicy();
  const profile = policy.profiles[profileName] || policy.profiles.implement;
  const probe = probeResult || probeSandbox(cfg, process.env, { skipWsl: process.platform === 'win32' });
  if (profile.requireOsEnforcement && probe.mode !== 'os_enforced') {
    throw makeError('SANDBOX_OS_UNAVAILABLE', `Sandbox profile "${profileName}" requires OS enforcement, but active backend is "${probe.preferred_backend}" (run srt-win install or install WSL bubblewrap)`);
  }
  const allProtectedPaths = (policy.protectedWritePrefixes || []).map((p) => path.join(path.resolve(cwd), p));
  const denyWrite = allProtectedPaths.filter((p) => fs.existsSync(p));
  const allowWrite = profile.writeBoundary === 'none' ? [path.resolve(scratchDir)] : [path.resolve(cwd), path.resolve(scratchDir)];
  return {
    mode: probe.mode, backend: probe.preferred_backend, profile: profileName,
    write_boundary: profile.writeBoundary, network: profile.network,
    srt_win: probe.windows_srt?.srt_win || null, sandbox_sid: probe.windows_srt?.sandbox_sid || null,
    deny_write: denyWrite, write_roots: profile.writeBoundary === 'none' ? [] : allowWrite,
    srt_settings: {
      network: { allowedDomains: profile.network === 'deny' ? [] : ['*'], deniedDomains: [] },
      filesystem: { denyRead: ['~/.ssh', '~/.aws', '~/.gnupg'], allowWrite, denyWrite: allProtectedPaths },
    },
  };
}
