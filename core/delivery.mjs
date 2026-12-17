import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { kvSetLossless, runInTx } from './db.mjs';
import { digest } from './run-request.mjs';
import path from 'node:path';
import { sha256Hex, makeError, safeJsonParse } from './config.mjs';
import { validateSandboxPath } from './sandbox.mjs';
import { runSandboxedCommand } from './workflow.mjs';

const OS_ENFORCED_RE = /^os_enforced(?::[A-Za-z0-9._-]+)?$/;
const CHECK_SPEC_RE = /^([a-z][a-z0-9-]{0,47})(?:@([0-9a-f]{64}))?$/;
const PIN_ENV_RE = /^COLLAB_HUB_CHECK_([A-Z][A-Z0-9_]{0,47})_SHA256$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const HEADER_PREFIX = '// @collab-check ';
const GOAL_HEADER_PREFIX = '// @collab-check-with-goal ';
const MAX_FAILED_IDS = 16;
const MAX_CATALOG_ENTRIES = 16;
const MAX_HEADER_BYTES = 1024;
const MAX_DISCOVERY_BYTES = 256 * 1024;
const MAX_GOAL_CHARS = 32000;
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
  return typeof value === 'string' && value.trim() && value.isWellFormed() && !CONTROL_CHAR_RE.test(value);
}

function isValidCheckGoal(value) {
  return typeof value === 'string' && value.length < MAX_GOAL_CHARS && Boolean(value.trim()) && value.isWellFormed();
}

function parsePublicHeader(bytes) {
  const first = bytes.subarray(0, MAX_HEADER_BYTES + 2);
  const lf = first.indexOf(10);
  const end = lf < 0 ? first.length : lf - Number(first[lf - 1] === 13);
  if (end > MAX_HEADER_BYTES) return null;
  try {
    const line = UTF8_DECODER.decode(first.subarray(0, end));
    const prefix = [HEADER_PREFIX, GOAL_HEADER_PREFIX].find(p => line.startsWith(p));
    if (!prefix || CONTROL_CHAR_RE.test(line)) return null;
    const value = JSON.parse(line.slice(prefix.length));
    if (value && Object.hasOwn(value, 'description') && Object.hasOwn(value, 'rules') &&
        Object.keys(value).length === 2 && isValidHeaderText(value.description) &&
        Array.isArray(value.rules) && value.rules.length && value.rules.length <= MAX_FAILED_IDS &&
        value.rules.every(isValidHeaderText)) {
      return prefix === GOAL_HEADER_PREFIX ? { ...value, goal_input: true } : value;
    }
  } catch { /* No readable public declaration. Named checks still work. */ }
  return null;
}

// Read once. Never import a host module or run its dependencies to discover its contract.
function readCheck(cfg, name, discovery) {
  const rel = 'local/goal-checks/' + name + '.mjs';
  const file = validateSandboxPath(rel, cfg.appRoot).canonical;
  const missing = () => makeError('CHECK_UNAVAILABLE', 'Requested host check is not installed.');
  if (path.relative(fs.realpathSync(cfg.appRoot), file).split(path.sep).join('/') !== rel ||
      !fs.existsSync(file) || !fs.statSync(file).isFile()) throw missing();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw missing();
    if (!discovery) return fs.readFileSync(fd);
    if (stat.size > MAX_DISCOVERY_BYTES) throw missing();
    const buf = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, buf) !== stat.size) throw missing();
    return buf.subarray(0, stat.size);
  } finally { fs.closeSync(fd); }
}

function pinnedCheck(cfg, name, discovery = false) {
  const bytes = readCheck(cfg, name, discovery);
  const revision = sha256Hex(bytes);
  if (revision !== process.env[pinEnvKey(name)]) {
    throw makeError('CHECK_NOT_PINNED', 'Host check does not match its configured SHA-256.');
  }
  return { bytes, revision, header: parsePublicHeader(bytes) };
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
  const catalog = [];
  for (const key of Object.keys(process.env).sort()) {
    const match = PIN_ENV_RE.exec(key);
    if (!match || !SHA256_HEX_RE.test(process.env[key])) continue;
    const name = match[1].toLowerCase().replaceAll('_', '-');
    try {
      const { revision, header } = pinnedCheck(cfg, name, true);
      if (header) catalog.push({ name, revision, ...header });
    } catch { /* Missing, stale and private entries do not affect other methods. */ }
    if (catalog.length >= MAX_CATALOG_ENTRIES) break;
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
  const { bytes, revision, header } = pinnedCheck(cfg, checkName);
  if (expectedRevision && revision !== expectedRevision) {
    throw makeError('CHECK_REVISION_CHANGED', 'Requested host check revision does not match installed revision.');
  }
  const goalInput = Boolean(header?.goal_input);
  const run = async (text, goal) => {
    if (goalInput && !isValidCheckGoal(goal)) {
      throw makeError('INVALID_CHECK_GOAL', 'Expected a non-empty UTF-8 check goal under 32000 UTF-16 units.');
    }
    const room = fs.mkdtempSync(path.join(cfg.dataDir, 'evaluate-'));
    try {
      fs.writeFileSync(path.join(room, 'check.mjs'), bytes, { flag: 'wx' });
      // srt-win does not forward stdin. Keep untrusted data off argv and separate from source.
      fs.writeFileSync(path.join(room, 'candidate.txt'), text, { flag: 'wx' });
      if (goalInput) {
        fs.writeFileSync(path.join(room, 'goal.txt'), goal, { encoding: 'utf8', flag: 'wx' });
      }
      return await checkDelivery({ cfg, projectDir: room, text });
    } finally {
      fs.rmSync(room, { recursive: true, force: true, maxRetries: 1 });
    }
  };
  return header
    ? { name: checkName, revision, ...header, run }
    : { name: checkName, revision, run };
}

// One immutable local destination per project and goal. No caller-supplied
// filenames. The receipt only stores provenance; a read-back verifies the bytes.
function destination(cfg, key) {
  return path.join(cfg.dataDir, 'received-' + key.slice(5) + '.txt');
}

function matchesFile(file, expected) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  return stat.isFile() && stat.size <= 128000 && sha256Hex(fs.readFileSync(file)) === expected;
}

export function inspectLocal(db, cfg, source) {
  const { task: { handoff: h }, key, version } = source;
  const row = db.prepare('SELECT value_json FROM kv WHERE key=?').get('received:' + key);
  const prior = safeJsonParse(row?.value_json);
  const matches = matchesFile(destination(cfg, key), h.artifact?.sha256);
  if (!row && matches === null) return;
  h.delivery = 'unconfirmed';
  h.next = 'inspect_original';
  if (!h.artifact || !SHA256_HEX_RE.test(version) || prior?.version !== version ||
      prior.sha256 !== h.artifact.sha256 || !parseCheckSpec(prior.check)?.expectedRevision) return;
  const prepared = /^[a-f0-9-]{36}$/.test(prior.stage);
  if (prior.seal !== digest(prepared ? [version,prior.check,prior.stage] : [version,prior.check])) return;
  if (matches) {
    h.delivery = 'read_back';
    h.next = 'done';
  } else {
    // A durable, still-present private copy can finish a local publication.
    // A missing or changed recipient after that copy is gone is never rewritten.
    if (matches !== null || !prepared) return;
    source.stage = destination(cfg, key) + '.' + prior.stage;
    if (!matchesFile(source.stage, prior.sha256)) return;
    h.delivery = 'prepared';
    h.next = 'collect';
  }
  h.artifact.status = 'checked';
  h.verified_by = prior.check;
}

async function verifyLocal(cfg, source, check) {
  const { handoff: h } = source.task;
  if (h.next === 'collect') {
    const pinned = h.check?.name + '@' + h.check?.revision;
    if (!parseCheckSpec(pinned)?.expectedRevision) {
      throw makeError('CHECK_REVISION_CHANGED', 'Cannot replace the original check.');
    }
    return pinned;
  }
  const method = loadCheck(cfg, check);
  if (method.goal_input) throw makeError('INVALID_CHECK_GOAL', 'Cannot recover the original brief from a receipt.');
  const result = await method.run(source.output);
  if (result.status !== 'passed' || result.sha256 !== h.artifact.sha256) {
    throw makeError('CHECK_NOT_PASSED', 'The recovered body did not pass this check.');
  }
  return method.name + '@' + method.revision;
}

function currentSource(read, before, method) {
  const source = read();
  if (source.version !== before.version || source.output !== before.output) {
    throw makeError('GOAL_INPUT_CHANGED', 'Source changed.');
  }
  const { verified_by, delivery } = source.task.handoff;
  if (delivery === 'unconfirmed' || (verified_by && verified_by !== method)) {
    throw makeError('LOCAL_RECEIPT_UNCONFIRMED', 'Inspect the original local receipt.');
  }
  return source;
}

// Commit the check and staging reference BEFORE exposing a recipient path.
// A failure to commit leaves no recipient, and a crash after commit needs no model.
function prepareLocal(db, cfg, read, before, method) {
  let owned;
  try {
    runInTx(db, () => {
      const { key, version, task, output } = currentSource(read, before, method);
      if (task.handoff.delivery !== 'no_receipt') return;
      if (task.handoff.next === 'verify') loadCheck(cfg, method);
      const stage = randomUUID();
      const draft = destination(cfg, key) + '.' + stage;
      const fd = fs.openSync(draft, 'wx', 0o600);
      owned = draft;
      try { fs.writeFileSync(fd, output); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      kvSetLossless(db, 'received:' + key, { version, stage, sha256: task.handoff.artifact.sha256,
        check: method, seal: digest([version,method,stage]) });
    });
  } catch (err) {
    if (owned) fs.rmSync(owned, {force:true});
    throw err;
  }
}

export async function receiveLocal(db, cfg, read, check) {
  const before = read();
  if (!before.output || !['verify','collect','done'].includes(before.task.handoff.next)) {
    throw makeError('GOAL_NOT_READY', 'Inspect the original goal. No new delivery.');
  }
  const method = before.task.handoff.verified_by ?? await verifyLocal(cfg, before, check);
  if (check !== undefined && check !== method && check !== method.split('@')[0]) {
    throw makeError('CHECK_REVISION_CHANGED', 'Receipt belongs to another check.');
  }
  if (before.task.handoff.delivery === 'no_receipt') prepareLocal(db, cfg, read, before, method);
  return runInTx(db, () => {
    const current = currentSource(read, before, method);
    const file = destination(cfg, current.key);
    const h = current.task.handoff;
    const replayed = h.delivery === 'read_back';
    if (h.delivery === 'prepared') {
      // link is exclusive; an existing recipient is never replaced.
      fs.linkSync(current.stage, file);
      fs.unlinkSync(current.stage);
      inspectLocal(db, cfg, current);
    }
    if (h.delivery !== 'read_back' || h.verified_by !== method) {
      throw makeError('LOCAL_RECEIPT_UNCONFIRMED', 'Inspect local bytes and receipt. No replacement.');
    }
    return { ok: true, id: current.task.id, file, sha256: h.artifact.sha256, check: method, replayed, delivery: h.delivery };
  });
}
