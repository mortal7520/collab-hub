import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PKG_VERSION = safeJsonParse(readTextSafe(path.join(REPO_ROOT, 'package.json')), {})?.version || '10.0.0';

export function nowIso() {
  return new Date().toISOString();
}

export function sha256Hex(input) {
  return createHash('sha256').update(typeof input === 'string' ? input : Buffer.from(input)).digest('hex');
}

export function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

export function boundedJson(value, maxBytes = 65536) {
  try {
    const s = JSON.stringify(value);
    if (s === undefined) return 'null';
    if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
    const preview = s.slice(0, Math.max(256, Math.floor(maxBytes / 2)));
    return JSON.stringify({ _truncated: true, original_bytes: Buffer.byteLength(s, 'utf8'), preview });
  } catch {
    return JSON.stringify({ _unserializable: true });
  }
}

export function makeError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

export async function raceWithTimeout(promise, timeoutMs, fallback = null) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), timeoutMs); timer.unref?.(); }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readTextSafe(filePath, fallback = '') {
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return fallback; }
}

function normCrossOsPath(p) {
  if (!p || typeof p !== 'string' || process.platform === 'win32') return p;
  const m = /^([a-zA-Z]):[\\/](.*)$/.exec(p);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replaceAll('\\', '/')}` : p;
}

export function toWslPath(p) {
  if (!p || typeof p !== 'string') return '';
  const m = /^([a-zA-Z]):[\\/](.*)$/.exec(p);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replaceAll('\\', '/')}` : p.replaceAll('\\', '/');
}

const LOCAL_BOOT = safeJsonParse(readTextSafe(path.join(REPO_ROOT, '.collab-hub.local.json')), {}) || {};

export function resolveRuntimeConfig(env = process.env) {
  const appRoot = normCrossOsPath(env.COLLAB_HUB_APP_ROOT || env.COLLAB_HUB_HOME || LOCAL_BOOT.appRoot) || path.join(os.homedir(), '.collab-hub');
  const workspaceRoot = normCrossOsPath(env.COLLAB_HUB_WORKSPACE_ROOT || env.COLLAB_HUB_WORKSPACE || LOCAL_BOOT.workspaceRoot) || process.cwd();
  const dataDir = path.join(appRoot, 'data');
  const dbPath = normCrossOsPath(env.COLLAB_HUB_DB_PATH) || path.join(dataDir, 'v10.db');
  const legacyDbPath = normCrossOsPath(env.COLLAB_HUB_LEGACY_DB_PATH) || path.join(dataDir, 'hub.db');
  const worktreeDir = normCrossOsPath(env.COLLAB_HUB_WORKTREE_DIR) || path.join(appRoot, 'worktrees');
  const statusDir = path.join(dataDir, 'status');
  const logDir = path.join(appRoot, 'logs');
  const integrationsPath = normCrossOsPath(env.COLLAB_HUB_INTEGRATIONS_PATH) || path.join(dataDir, 'integrations.json');
  const port = Number(env.COLLAB_HUB_PORT || 5290);
  const mailPort = Number(env.COLLAB_HUB_MAIL_PORT || 5291);
  const localInt = safeJsonParse(readTextSafe(integrationsPath), {}) || {};
  const pick = (k, envK, fb = '') => env[envK] || localInt[k] || fb;
  return {
    appRoot, workspaceRoot, dataDir, dbPath, legacyDbPath, worktreeDir, statusDir, logDir, integrationsPath,
    host: '127.0.0.1',
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 5290,
    mailUrl: `http://127.0.0.1:${Number.isInteger(mailPort) && mailPort > 0 ? mailPort : 5291}`,
    integrations: {
      nodeExe: process.execPath || 'node',
      publicTeam: localInt.publicTeam,
      batonLauncher: pick('batonLauncher', 'COLLAB_HUB_BATON_LAUNCHER'),
      wslDistro: pick('wslDistro', 'COLLAB_HUB_WSL_DISTRO'),
      wslUser: pick('wslUser', 'COLLAB_HUB_WSL_USER'),
      dshSocket: pick('dshSocket', 'COLLAB_HUB_DSH_SOCKET'),
      museOperatorClient: pick('museOperatorClient', 'COLLAB_HUB_MUSE_CLIENT'),
      musePublisherSocket: pick('musePublisherSocket', 'COLLAB_HUB_MUSE_SOCKET'),
      musePeerIp: pick('musePeerIp', 'COLLAB_HUB_MUSE_PEER_IP'),
      museToolsCli: pick('museToolsCli', 'COLLAB_HUB_MUSE_TOOLS_CLI'),
      codexCloudEnvId: pick('codexCloudEnvId', 'COLLAB_HUB_CODEX_CLOUD_ENV'),
      codyncHostUrl: pick('codyncHostUrl', 'COLLAB_HUB_CODYNC_URL', 'http://127.0.0.1:19222'),
      cliSessionProviders: localInt.cliSessionProviders && typeof localInt.cliSessionProviders === 'object' ? localInt.cliSessionProviders : {},
    },
  };
}

export function ensureRuntimeDirs(cfg = resolveRuntimeConfig()) {
  for (const d of [cfg.appRoot, cfg.dataDir, cfg.worktreeDir, cfg.statusDir, cfg.logDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return cfg;
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_GIT_REF_RE = /^(?!-)(?!.*\.\.)(?!.*[\0\r\n\s~^:?*\[\\])[A-Za-z0-9._/-]{1,128}$/;
const SAFE_GIT_REV_RE = /^(?!-)(?!.*\.\.)(?!.*[\0\r\n\s:?*\[\\])[A-Za-z0-9._/@~^-]{1,128}$/;

export function assertSafeId(val, label = 'id') {
  if (typeof val !== 'string' || !SAFE_ID_RE.test(val) || val.includes('..')) {
    throw makeError('INVALID_ID', `Invalid ${label}: "${val}"`);
  }
  return val;
}

export function assertSafeGitRef(val) {
  if (typeof val !== 'string' || !SAFE_GIT_REF_RE.test(val) || val.endsWith('/') || val.endsWith('.lock')) {
    throw makeError('INVALID_GIT_REF', `Unsafe git ref: "${val}"`);
  }
  return val;
}

export function assertSafeGitRev(val) {
  if (typeof val !== 'string' || !SAFE_GIT_REV_RE.test(val) || val.endsWith('/') || val.endsWith('.lock')) {
    throw makeError('INVALID_GIT_REF', `Unsafe git rev: "${val}"`);
  }
  return val;
}

export function parseRetryAfterSeconds(text, nowMs = Date.now()) {
  const raw = String(text || '');
  const clamp = (sec) => Math.max(60, Math.min(7 * 86400, Math.round(sec)));
  const rel = /retry[-_\s]+after[:=\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|minutes|h|hr|hours)?\b/i.exec(raw)
    || /try\s+again\s+in\s+(\d+(?:\.\d+)?)\s*(s|sec|seconds|m|min|minutes|h|hr|hours)\b/i.exec(raw);
  if (rel) {
    const val = Number(rel[1]);
    const unit = String(rel[2] || 's').toLowerCase();
    const mult = unit.startsWith('ms') ? 0.001 : (unit.startsWith('h') ? 3600 : (unit.startsWith('m') ? 60 : 1));
    if (Number.isFinite(val) && val > 0) return clamp(val * mult);
  }
  const at = /try\s+again\s+at\s+([A-Za-z0-9,:\s+-]{6,48}?)(?:\.|$|\n)/i.exec(raw);
  if (at) {
    const cleaned = at[1].replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/gi, '$1').trim();
    const targetMs = Date.parse(cleaned);
    if (Number.isFinite(targetMs) && targetMs > nowMs) return clamp((targetMs - nowMs) / 1000);
  }
  return null;
}

export function findOnPath(names, env = process.env) {
  const dirs = String(env.PATH || '').split(path.delimiter).map((s) => s.replace(/^"(.*)"$/, '$1').trim()).filter(Boolean);
  const winExts = ['.exe', '.cmd', '.bat'];
  for (const name of names) {
    if (path.isAbsolute(name) && fs.existsSync(name)) return name;
    const exts = process.platform === 'win32' ? (path.extname(name) ? [''] : winExts) : [''];
    for (const dir of dirs) {
      for (const ext of exts) {
        const cand = path.join(dir, ext && name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`);
        try { if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand; } catch { /* skip unreadable */ }
      }
    }
  }
  return null;
}
