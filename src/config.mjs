import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPlainObject, normPosix, safeJsonParse } from './kernel/util.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_PATH = path.join(REPO_ROOT, 'package.json');

function readJsonObj(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = safeJsonParse(fs.readFileSync(filePath, 'utf8'), null);
    return isPlainObject(parsed) ? parsed : {};
  } catch { /* ignore invalid optional json */ return {}; }
}

function readDiskVersion() {
  try { const v = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'))?.version; return v ? String(v) : null; }
  catch { /* ignore */ return null; }
}

export const APP_VERSION = readDiskVersion() || '1.1.0';
export function checkVersionDrift() {
  const diskVersion = readDiskVersion() || APP_VERSION;
  return { loaded_version: APP_VERSION, disk_version: diskVersion, drifted: diskVersion !== APP_VERSION };
}

function normalizeCrossOsPath(p) {
  if (!p || typeof p !== 'string' || process.platform === 'win32') return p;
  const m = /^([a-zA-Z]):[\\/](.*)$/.exec(p);
  return m ? `/mnt/${m[1].toLowerCase()}/${normPosix(m[2])}` : p;
}

const LOCAL_BOOT = readJsonObj(path.join(REPO_ROOT, '.collab-hub.local.json'));
const envPath = (...vals) => normalizeCrossOsPath(vals.find(Boolean));

export const APP_ROOT = envPath(process.env.COLLAB_HUB_APP_ROOT, process.env.COLLAB_HUB_HOME, LOCAL_BOOT.appRoot) || path.join(os.homedir(), '.collab-hub');
export const WORKSPACE_ROOT = envPath(process.env.COLLAB_HUB_WORKSPACE_ROOT, process.env.COLLAB_HUB_WORKSPACE, LOCAL_BOOT.workspaceRoot) || process.cwd();
export const DATA_DIR = path.join(APP_ROOT, 'data');
export const DB_PATH = envPath(process.env.COLLAB_HUB_DB_PATH) || path.join(DATA_DIR, 'hub.db');
export const MEMORY_DIR = envPath(process.env.COLLAB_HUB_MEMORY_DIR) || path.join(DATA_DIR, 'memory');
export const WORKTREE_DIR = envPath(process.env.COLLAB_HUB_WORKTREE_DIR) || path.join(APP_ROOT, 'worktrees');
export const LOG_DIR = path.join(APP_ROOT, 'logs');
export const PAYLOAD_DIR = path.join(DATA_DIR, 'muse-payloads');
export const POLICY_PATH = envPath(process.env.COLLAB_HUB_POLICY_PATH) || path.join(DATA_DIR, 'hub-policy.json');
export const INTEGRATIONS_PATH = envPath(process.env.COLLAB_HUB_INTEGRATIONS_PATH) || path.join(DATA_DIR, 'integrations.json');

export const DASHBOARD_HOST = '127.0.0.1';
export const DASHBOARD_PORT = Number(process.env.COLLAB_HUB_PORT || 5290);
export const MAIL_HOST = '127.0.0.1';
export const MAIL_PORT = Number(process.env.COLLAB_HUB_MAIL_PORT || 5291);
export const MAIL_BASE_URL = `http://${MAIL_HOST}:${MAIL_PORT}`;
export const DESKTOP_FRESHNESS_TTL_MS = Number(process.env.COLLAB_HUB_DESKTOP_TTL_MS || 15 * 60 * 1000);
export const MAX_PROMPT_BYTES = 256 * 1024;

const LOCAL_INT = readJsonObj(INTEGRATIONS_PATH);
const pickInt = (envKey, localKey, fb = '') => process.env[envKey] || LOCAL_INT[localKey] || fb;

export const INTEGRATIONS = Object.freeze({
  nodeExe: process.execPath || 'node',
  ...Object.fromEntries([
    ['batonLauncher', 'COLLAB_HUB_BATON_LAUNCHER'], ['wslDistro', 'COLLAB_HUB_WSL_DISTRO'], ['wslUser', 'COLLAB_HUB_WSL_USER'],
    ['dshService', 'COLLAB_HUB_DSH_SERVICE', 'dsh-web.service'], ['dshSocket', 'COLLAB_HUB_DSH_SOCKET'],
    ['museOperatorClient', 'COLLAB_HUB_MUSE_CLIENT'], ['musePublisherSocket', 'COLLAB_HUB_MUSE_SOCKET'],
    ['museRelayIp', 'COLLAB_HUB_MUSE_RELAY_IP'], ['musePeerIp', 'COLLAB_HUB_MUSE_PEER_IP'],
    ['tailscaleExe', 'COLLAB_HUB_TAILSCALE_EXE', 'tailscale'],
    ['claudeWorkerClient', 'COLLAB_HUB_CLAUDE_WORKER_CLIENT'], ['claudeWorkerRelayDir', 'COLLAB_HUB_CLAUDE_RELAY_DIR'],
  ].map(([k, envK, fb = '']) => [k, pickInt(envK, k, fb)])),
  claudeCooldownSeconds: Number(pickInt('COLLAB_HUB_CLAUDE_COOLDOWN_S', 'claudeCooldownSeconds', 1800)),
  customHealthProbes: Array.isArray(LOCAL_INT.customHealthProbes) ? LOCAL_INT.customHealthProbes : [],
});

export function isOptionalIntegrationConfigured(memberId) {
  if (memberId === 'dsh') return Boolean(INTEGRATIONS.batonLauncher || (process.platform === 'win32' && INTEGRATIONS.wslDistro && INTEGRATIONS.wslUser && INTEGRATIONS.dshSocket));
  if (memberId === 'muse') return Boolean(INTEGRATIONS.museOperatorClient && INTEGRATIONS.musePublisherSocket && INTEGRATIONS.musePeerIp);
  return true;
}

const EXE = process.platform === 'win32' ? '.exe' : '';
const VENV_BIN = process.platform === 'win32' ? 'Scripts' : 'bin';
const AST_GREP_PRIMARY = path.join(APP_ROOT, 'bin', `ast-grep${EXE}`);

export const TOOLKIT_PATHS = Object.freeze({
  cassExe: path.join(APP_ROOT, 'bin', `cass${EXE}`), cassDataDir: path.join(DATA_DIR, 'cass'),
  astGrepExe: fs.existsSync(AST_GREP_PRIMARY) ? AST_GREP_PRIMARY : path.join(APP_ROOT, 'bin', `sg${EXE}`),
  beadsExe: path.join(APP_ROOT, 'bin', `bd${EXE}`),
  repomixCjs: path.join(APP_ROOT, 'tools', 'repomix', 'node_modules', 'repomix', 'bin', 'repomix.cjs'),
  markitdownExe: path.join(APP_ROOT, 'tools', 'markitdown-venv', VENV_BIN, `markitdown${EXE}`),
  provenanceJson: path.join(APP_ROOT, 'bin', 'provenance.json'),
});

const ALL_ROLES = ['planner', 'researcher', 'implementer', 'tester', 'reviewer', 'synthesizer'];
const DESKTOP_CAPS = ['local_fs', 'coding', 'testing', 'review', 'planning', 'synthesis', 'desktop_native'];
const mkMem = (id, name, driver, defaultChannel, roles, capabilities) => ({ id, name, driver, defaultChannel, roles, capabilities });

export const MEMBERS = Object.freeze({
  codex: mkMem('codex', 'Codex', 'desktop-native', 'desktop-native', [...ALL_ROLES], [...DESKTOP_CAPS]),
  agy: mkMem('agy', 'AGY (Antigravity)', 'desktop-native', 'desktop-native', [...ALL_ROLES], [...DESKTOP_CAPS, 'browser']),
  claude: mkMem('claude', 'Claude', 'claude-dual', 'dual-mode', ['planner', 'researcher', 'implementer', 'reviewer', 'synthesizer'], ['local_fs', 'coding', 'review', 'planning', 'research', 'synthesis', 'desktop_native', 'background_cli']),
  dsh: mkMem('dsh', 'WSL DSH', 'dsh-baton', 'dsh-baton', [...ALL_ROLES], ['local_linux', 'coding', 'testing', 'review', 'planning', 'research', 'synthesis', 'background_auto']),
  muse: mkMem('muse', 'Muse (Cloud)', 'muse-tailnet', 'muse-tailnet', ['planner', 'researcher', 'reviewer', 'synthesizer'], ['research', 'review', 'planning', 'synthesis', 'background_auto', 'remote_cloud']),
});

export const DEFAULT_MEMBER_SEEDS = MEMBERS;
export const VALID_ROLES = new Set(ALL_ROLES);
export const ROLE_ALIASES = Object.freeze({
  architect: 'planner', designer: 'implementer', ui: 'implementer', ux: 'implementer', frontend: 'implementer', developer: 'implementer', engineer: 'implementer',
  writer: 'synthesizer', copywriter: 'synthesizer', docs: 'synthesizer', editor: 'synthesizer', auditor: 'reviewer', security: 'reviewer', critic: 'reviewer',
  qa: 'tester', ops: 'tester', devops: 'tester', runner: 'tester', analyst: 'researcher', scout: 'researcher',
});

export const normalizeRole = (role) => { const raw = String(role || '').trim().toLowerCase(); return VALID_ROLES.has(raw) ? raw : (ROLE_ALIASES[raw] || String(role || '').trim()); };

export const VALID_MEMBERS = new Set(Object.keys(MEMBERS));
export const NATIVE_MEMBERS = new Set(['codex', 'agy', 'claude']);
export const BACKGROUND_MEMBERS = new Set(['dsh', 'muse', 'claude']);
export const VALID_DRIVERS = new Set(['desktop-native', 'claude-dual', 'dsh-baton', 'muse-tailnet', 'generic-cli', 'openai-http']);
export const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const SAFE_GIT_REF_RE = /^(?!-)(?!.*\.\.)(?!.*[\0\r\n\s~^:?*\[\\])[A-Za-z0-9._\/-]{1,128}$/;

export function assertStrictBoolean(value, field = 'confirmed') { if (value !== undefined && typeof value !== 'boolean') throw new Error(`${field} must be a strict boolean`); }
export function assertValidAgentId(value) { if (typeof value !== 'string' || !AGENT_ID_RE.test(value)) throw new Error(`Invalid agent_id "${value}": use 2-32 lowercase letters, digits, '-' or '_'.`); return value; }
export function assertValidTaskId(value, label = 'task_id') { if (typeof value !== 'string' || !TASK_ID_RE.test(value)) throw new Error(`Invalid ${label}: must match ${TASK_ID_RE} (no slashes, dots, or traversal).`); return value; }
export function assertValidMember(value, allowed = VALID_MEMBERS) { if (typeof value !== 'string' || !allowed.has(value)) throw new Error(`Invalid member "${value}". Allowed: ${[...allowed].join(', ')}`); return value; }
export function assertValidGitRef(value) { if (typeof value !== 'string' || !SAFE_GIT_REF_RE.test(value) || value.endsWith('/') || value.endsWith('.lock')) throw new Error(`Unsafe or invalid git ref: ${value}`); return value; }

export const APPROVAL_POLICY_MODES = Object.freeze(['manual_compat', 'auto_safe', 'auto_dev', 'strict_manual']);

export const defaultPolicy = () => ({
  schemaVersion: 1, allowedWorkspaceRoot: WORKSPACE_ROOT, allowedWorktreeRoot: WORKTREE_DIR,
  claudeCliAllowedRoots: [WORKSPACE_ROOT, WORKTREE_DIR], claudeCooldownSeconds: INTEGRATIONS.claudeCooldownSeconds,
  approvalPolicy: { mode: 'manual_compat' },
});

export function ensureRuntimeDirs() {
  for (const dir of [APP_ROOT, DATA_DIR, MEMORY_DIR, WORKTREE_DIR, LOG_DIR, PAYLOAD_DIR]) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(POLICY_PATH)) {
    try { fs.writeFileSync(POLICY_PATH, JSON.stringify(defaultPolicy(), null, 2) + '\n', { flag: 'wx', encoding: 'utf8' }); }
    catch (err) { if (err.code !== 'EEXIST') console.error(`[collab-hub] failed writing default policy: ${err.message}`); }
  }
}

function splitEnvRootList(raw) {
  const s = String(raw || '');
  if (!s) return [];
  if (process.platform === 'win32') return s.split(';').map((p) => p.trim()).filter(Boolean);
  const parts = [];
  let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === ';' || (ch === ':' && !(/^[A-Za-z]$/.test(cur.trim()) && (s[i + 1] === '\\' || s[i + 1] === '/')))) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const POLICY_STAT_CACHE = new Map();
const POLICY_SETTLE_NS = 120_000_000n;

function settledFileSig(filePath) {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    if ((nowNs - st.mtimeNs) < POLICY_SETTLE_NS || (nowNs - st.ctimeNs) < POLICY_SETTLE_NS) return null;
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (err) {
    return err?.code === 'ENOENT' ? 'ENOENT' : null;
  }
}

export function loadPolicy(policyPath = POLICY_PATH) {
  const localCfgPath = path.join(APP_ROOT, 'local', 'config.json');
  const polSig = settledFileSig(policyPath), localSig = settledFileSig(localCfgPath);
  const envRoots = process.env.COLLAB_HUB_EXTRA_ROOTS || '';
  const cacheSig = (polSig && localSig) ? `${polSig}|${localSig}|${envRoots}` : null;
  if (cacheSig) {
    const hit = POLICY_STAT_CACHE.get(policyPath);
    if (hit && hit.sig === cacheSig) {
      const v = hit.value;
      return {
        ...v,
        extraAllowedRoots: [...v.extraAllowedRoots],
        ...(Array.isArray(v.claudeCliAllowedRoots) ? { claudeCliAllowedRoots: [...v.claudeCliAllowedRoots] } : {}),
        approvalPolicy: { ...v.approvalPolicy },
      };
    }
  }
  const defaults = defaultPolicy(), localCfg = readJsonObj(localCfgPath);
  const extraAllowedRoots = [
    ...(Array.isArray(localCfg.extraAllowedRoots) ? localCfg.extraAllowedRoots.filter((x) => typeof x === 'string' && x.trim()) : []),
    ...splitEnvRootList(envRoots),
  ].map(normalizeCrossOsPath).filter(Boolean);
  const failClosed = (msg) => { console.error(msg); return { ...defaults, approvalPolicy: { mode: 'strict_manual' }, extraAllowedRoots }; };

  let rawText, parsed;
  try { rawText = fs.readFileSync(policyPath, 'utf8'); }
  catch (err) {
    if (err?.code !== 'ENOENT') return failClosed(`[collab-hub] failed to read ${policyPath}: ${err.message}; failing closed`);
    const out = { ...defaults, extraAllowedRoots };
    if (cacheSig) { if (POLICY_STAT_CACHE.size >= 16) POLICY_STAT_CACHE.clear(); POLICY_STAT_CACHE.set(policyPath, { sig: cacheSig, value: { ...out, extraAllowedRoots: [...out.extraAllowedRoots], approvalPolicy: { ...out.approvalPolicy } } }); }
    return out;
  }
  try { parsed = JSON.parse(rawText); } catch (err) { return failClosed(`[collab-hub] failed to parse ${policyPath}: ${err.message}; failing closed`); }
  if (!isPlainObject(parsed)) return failClosed(`[collab-hub] invalid policy object in ${policyPath}; failing closed`);

  const merged = { ...defaults, ...parsed };
  if (merged.allowedWorkspaceRoot) merged.allowedWorkspaceRoot = normalizeCrossOsPath(merged.allowedWorkspaceRoot);
  if (merged.allowedWorktreeRoot) merged.allowedWorktreeRoot = normalizeCrossOsPath(merged.allowedWorktreeRoot);
  if (Array.isArray(merged.claudeCliAllowedRoots)) merged.claudeCliAllowedRoots = merged.claudeCliAllowedRoots.map(normalizeCrossOsPath);
  merged.extraAllowedRoots = [...(Array.isArray(merged.extraAllowedRoots) ? merged.extraAllowedRoots.map(normalizeCrossOsPath) : []), ...extraAllowedRoots];
  if (Object.hasOwn(parsed, 'approvalPolicy') && parsed.approvalPolicy !== undefined) {
    const rawApproval = parsed.approvalPolicy, isObj = isPlainObject(rawApproval);
    const rawMode = isObj && typeof rawApproval.mode === 'string' ? rawApproval.mode : null;
    const mode = rawMode && APPROVAL_POLICY_MODES.includes(rawMode) ? rawMode : 'strict_manual';
    merged.approvalPolicy = isObj ? { ...rawApproval, mode } : { mode };
  } else merged.approvalPolicy = { mode: 'manual_compat' };
  if (cacheSig) {
    if (POLICY_STAT_CACHE.size >= 16) POLICY_STAT_CACHE.clear();
    POLICY_STAT_CACHE.set(policyPath, {
      sig: cacheSig,
      value: {
        ...merged,
        extraAllowedRoots: [...merged.extraAllowedRoots],
        ...(Array.isArray(merged.claudeCliAllowedRoots) ? { claudeCliAllowedRoots: [...merged.claudeCliAllowedRoots] } : {}),
        approvalPolicy: { ...merged.approvalPolicy },
      },
    });
  }
  return merged;
}

const isInsideRoot = (rootNorm, targetNorm) => { const rel = path.relative(rootNorm, targetNorm); return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };

export function resolveProjectDir(input, { requireSubdir = false, workspaceRoot = null, extraRoots = null } = {}) {
  if (typeof input !== 'string' || !input.trim() || /[\0\r\n]/.test(input)) throw new Error('Project directory must be a non-empty path inside allowed roots.');
  const policy = loadPolicy();
  const trimSep = (p) => { const n = path.resolve(p); return n.length > 3 ? n.replace(/[\\/]+$/, '') : n; };
  const rp = fs.realpathSync.native || fs.realpathSync;
  const primaryRoot = trimSep(workspaceRoot || policy.allowedWorkspaceRoot || WORKSPACE_ROOT);
  const rawExtra = extraRoots ?? [policy.allowedWorktreeRoot || WORKTREE_DIR, ...(Array.isArray(policy.extraAllowedRoots) ? policy.extraAllowedRoots : [])];
  const rawRoots = [...new Set([primaryRoot, ...rawExtra.filter(Boolean).map(trimSep)])];
  const canonicalRootsSet = new Set();
  const rootsSet = new Set(rawRoots);
  for (const r of rawRoots) {
    try { const cr = trimSep(rp(r)); canonicalRootsSet.add(cr); rootsSet.add(cr); } catch { /* nonexistent root */ }
  }
  const roots = [...rootsSet];

  let raw = input.trim();
  if (process.platform === 'win32') {
    if (/^\/mnt\/[a-z]\//i.test(raw)) raw = `${raw[5].toUpperCase()}:\\${raw.slice(7).replaceAll('/', '\\')}`;
    if (!/^[a-zA-Z]:[\\/]/.test(raw) || /[:*?"<>|]/.test(raw.slice(2))) throw new Error(`Invalid Windows project path: ${input}`);
  } else if (!path.isAbsolute(raw)) throw new Error(`Project path must be absolute: ${input}`);

  const normalized = trimSep(raw);
  if (process.platform === 'win32' && normalized.slice(3).split('\\').filter(Boolean).some((p) => /[. ]$/.test(p))) throw new Error(`Ambiguous Windows path component in ${normalized}`);
  const matchedRoot = roots.find((r) => isInsideRoot(r, normalized));
  if (!matchedRoot) throw new Error(`Project path must remain inside allowed roots (${roots.join(', ')}): got ${normalized}`);
  if (requireSubdir && (!path.relative(matchedRoot, normalized) || path.relative(matchedRoot, normalized) === '.')) throw new Error(`Must specify a concrete project subdirectory under ${matchedRoot}, not the root directory.`);
  let st;
  try { st = fs.statSync(normalized); } catch { st = null; }
  if (!st || !st.isDirectory()) throw new Error(`Project directory does not exist: ${normalized}`);

  let canonical;
  try { canonical = trimSep(rp(normalized)); } catch { canonical = normalized; }
  const canonicalRoots = [...canonicalRootsSet];
  const canonicalMatch = canonicalRoots.find((r) => isInsideRoot(r, canonical));
  if (!canonicalMatch) throw new Error(`Resolved symlink escapes allowed roots (${canonicalRoots.join(', ')}): ${canonical}`);
  if (requireSubdir && (!path.relative(canonicalMatch, canonical) || path.relative(canonicalMatch, canonical) === '.')) throw new Error(`Resolved path must be a concrete subdirectory under ${canonicalMatch}.`);
  return { windows: canonical, path: canonical, wsl: /^[a-zA-Z]:\\/.test(canonical) ? toWslPath(canonical) : canonical, matched_root: canonicalMatch };
}

export function toWslPath(winPath) {
  const match = /^([a-zA-Z]):\\(.*)$/.exec(path.win32.normalize(winPath));
  return match ? `/mnt/${match[1].toLowerCase()}/${normPosix(match[2])}` : winPath;
}
