import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex, makeError } from './config.mjs';
import { validateSandboxPath } from './sandbox.mjs';
import { runSandboxedCommand } from './workflow.mjs';

const OS_ENFORCED_RE = /^os_enforced(?::[A-Za-z0-9._-]+)?$/;
const CHECK_SPEC_RE = /^([a-z][a-z0-9-]{0,47})(?:@([0-9a-f]{64}))?$/;
const PIN_ENV_RE = /^COLLAB_HUB_CHECK_([A-Z][A-Z0-9_]{0,47})_SHA256$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const HEADER_PREFIX = '// @collab-check ';
const MAX_FAILED_IDS = 16;
const MAX_CATALOG_ENTRIES = 16;
const MAX_HEADER_BYTES = 1024;
const MAX_DISCOVERY_BYTES = 256 * 1024;
const MIN_RULE_ID = 1;
const MAX_RULE_ID = 99;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function pinEnvKey(name) {
  return 'COLLAB_HUB_CHECK_' + name.replaceAll('-', '_').toUpperCase() + '_SHA256';
}

function parseCheckSpec(spec) {
  if (typeof spec !== 'string') return null;
  const match = CHECK_SPEC_RE.exec(spec);
  if (!match) return null;
  return { name: match[1], expectedRevision: match[2] ?? null };
}

function isValidHeaderText(value) {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHAR_RE.test(value);
}

function parsePublicHeader(bytes) {
  const probe = bytes.subarray(0, MAX_HEADER_BYTES + 2);
  const lfIdx = probe.indexOf(0x0a);
  let lineEnd = lfIdx === -1 ? probe.length : lfIdx;
  if (lfIdx !== -1 && lineEnd > 0 && probe[lineEnd - 1] === 0x0d) {
    lineEnd -= 1;
  }
  if (lineEnd < HEADER_PREFIX.length || lineEnd > MAX_HEADER_BYTES) {
    return null;
  }
  let line;
  try {
    line = UTF8_DECODER.decode(probe.subarray(0, lineEnd));
  } catch {
    return null;
  }
  if (!line.startsWith(HEADER_PREFIX)) return null;
  const jsonText = line.slice(HEADER_PREFIX.length);
  if (!jsonText.startsWith('{') || !jsonText.endsWith('}') || /[\r\u2028\u2029]/.test(jsonText)) {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const keys = Object.keys(payload);
  if (keys.length !== 2 || !Object.hasOwn(payload, 'description') || !Object.hasOwn(payload, 'rules')) {
    return null;
  }
  if (!isValidHeaderText(payload.description)) {
    return null;
  }
  if (!Array.isArray(payload.rules) || payload.rules.length < 1 || payload.rules.length > MAX_FAILED_IDS) {
    return null;
  }
  for (const rule of payload.rules) {
    if (!isValidHeaderText(rule)) return null;
  }
  return { description: payload.description, rules: [...payload.rules] };
}

function resolveCheckFile(cfg, name, rootReal = null) {
  const rel = 'local/goal-checks/' + name + '.mjs';
  const file = validateSandboxPath(rel, cfg.appRoot).canonical;
  const resolvedRoot = rootReal ?? fs.realpathSync(cfg.appRoot);
  if (path.relative(resolvedRoot, file).split(path.sep).join('/') !== rel || !fs.existsSync(file)) {
    return null;
  }
  const stat = fs.statSync(file);
  return stat.isFile() ? { file, stat } : null;
}

function readExactUpTo(fd, maxBytes) {
  const chunks = [];
  let total = 0;
  const bufSize = Math.min(maxBytes, 16384);
  while (total < maxBytes) {
    const chunk = Buffer.allocUnsafe(Math.min(bufSize, maxBytes - total));
    const n = fs.readSync(fd, chunk, 0, chunk.length, null);
    if (n === 0) break;
    chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
    total += n;
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

function readDiscoveryEntry(cfg, name, pin, rootReal) {
  let fd = -1;
  try {
    const resolved = resolveCheckFile(cfg, name, rootReal);
    if (!resolved || resolved.stat.size > MAX_DISCOVERY_BYTES) return null;
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(resolved.file, openFlags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > MAX_DISCOVERY_BYTES) return null;
    const head = readExactUpTo(fd, MAX_HEADER_BYTES + 2);
    const header = parsePublicHeader(head);
    if (!header) return null;
    let bytes = head;
    if (head.length === MAX_HEADER_BYTES + 2) {
      const rest = readExactUpTo(fd, MAX_DISCOVERY_BYTES - head.length + 1);
      if (head.length + rest.length > MAX_DISCOVERY_BYTES) return null;
      if (rest.length > 0) bytes = Buffer.concat([head, rest], head.length + rest.length);
    }
    const revision = sha256Hex(bytes);
    if (revision !== pin) return null;
    return { name, revision, description: header.description, rules: header.rules };
  } catch {
    return null;
  } finally {
    if (fd !== -1) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function unavailable(sha256 = '') {
  return { status: 'unavailable', sha256, failed: [] };
}

function isOsEnforced(enforcement) {
  return typeof enforcement === 'string' && OS_ENFORCED_RE.test(enforcement);
}

function parseFailedIds(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_FAILED_IDS) return null;
  const seen = new Set();
  for (const item of raw) {
    if (!Number.isInteger(item) || item < MIN_RULE_ID || item > MAX_RULE_ID || seen.has(item)) {
      return null;
    }
    seen.add(item);
  }
  return [...seen];
}

async function checkDelivery({ text, projectDir, cfg }) {
  const sha256 = sha256Hex(text);
  let res;
  try {
    res = await runSandboxedCommand({
      cwd: projectDir,
      commandArgs: [process.execPath, 'check.mjs'],
      sandboxProfile: 'strict',
      cfg,
    });
  } catch {
    return unavailable(sha256);
  }
  return parseCheckResult(res, sha256);
}

export function parseCheckResult(res, sha256) {
  if (!isOsEnforced(res?.enforcement) || res.stdout_truncated !== false || res.signal ||
      ![0, 1].includes(res.code) || res.ok !== (res.code === 0) || typeof res.stdout !== 'string') {
    return unavailable(sha256);
  }

  let payload;
  try {
    payload = JSON.parse(res.stdout);
  } catch {
    return unavailable(sha256);
  }

  if (payload?.sha256 !== sha256 || !Array.isArray(payload.failed) || Object.keys(payload).length !== 2) {
    return unavailable(sha256);
  }

  if (res.code === 0) {
    return payload.failed.length === 0
      ? { status: 'passed', sha256, failed: [] }
      : unavailable(sha256);
  }

  const failed = parseFailedIds(payload.failed);
  return failed ? { status: 'revise', sha256, failed } : unavailable(sha256);
}

export function listChecks(cfg) {
  if (!cfg || typeof cfg.appRoot !== 'string' || !cfg.appRoot) return [];
  let rootReal;
  try {
    rootReal = fs.realpathSync(cfg.appRoot);
  } catch {
    return [];
  }

  const candidates = [];
  const seenNames = new Set();
  for (const key of Object.keys(process.env)) {
    const match = PIN_ENV_RE.exec(key);
    if (!match) continue;
    const pin = process.env[key];
    if (typeof pin !== 'string' || !SHA256_HEX_RE.test(pin)) continue;
    const name = match[1].toLowerCase().replaceAll('_', '-');
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    candidates.push({ name, pin });
  }
  candidates.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const catalog = [];
  for (const { name, pin } of candidates) {
    if (catalog.length >= MAX_CATALOG_ENTRIES) break;
    const entry = readDiscoveryEntry(cfg, name, pin, rootReal);
    if (entry) catalog.push(entry);
  }
  return catalog;
}

// The host installs single-file checkers. No code or arguments from the working
// directory, the supplied objective, or another member enter the command line.
export function loadCheck(cfg, name) {
  const parsed = parseCheckSpec(name);
  if (!parsed) {
    throw makeError('INVALID_CHECK', 'Expected a host check name.');
  }
  const { name: checkName, expectedRevision } = parsed;
  const resolved = resolveCheckFile(cfg, checkName);
  if (!resolved) {
    throw makeError('CHECK_UNAVAILABLE', 'Requested host check is not installed.');
  }
  const bytes = fs.readFileSync(resolved.file);
  const revision = sha256Hex(bytes);
  const pin = process.env[pinEnvKey(checkName)];
  if (revision !== pin) throw makeError('CHECK_NOT_PINNED', 'Host check does not match its configured SHA-256.');
  if (expectedRevision && revision !== expectedRevision) {
    throw makeError('CHECK_REVISION_CHANGED', 'Requested host check revision does not match installed revision.');
  }
  const header = parsePublicHeader(bytes);
  const run = async text => {
    const room = fs.mkdtempSync(path.join(cfg.dataDir, 'evaluate-'));
    try {
      fs.writeFileSync(path.join(room, 'check.mjs'), bytes, { flag: 'wx' });
      // srt-win does not forward stdin. Keep untrusted data off argv and separate from source.
      fs.writeFileSync(path.join(room, 'candidate.txt'), text, { flag: 'wx' });
      return await checkDelivery({ cfg, projectDir: room, text });
    } finally {
      fs.rmSync(room, { recursive: true, force: true, maxRetries: 1 });
    }
  };
  return header
    ? { name: checkName, revision, description: header.description, rules: header.rules, run }
    : { name: checkName, revision, run };
}
