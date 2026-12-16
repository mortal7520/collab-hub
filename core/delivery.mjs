import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex, makeError } from './config.mjs';
import { validateSandboxPath } from './sandbox.mjs';
import { runSandboxedCommand } from './workflow.mjs';

const OS_ENFORCED_RE = /^os_enforced(?::[A-Za-z0-9._-]+)?$/;
const MAX_FAILED_IDS = 16;
const MIN_RULE_ID = 1;
const MAX_RULE_ID = 99;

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
  if (
    !res
    || typeof res !== 'object'
    || !isOsEnforced(res.enforcement)
    || res.stdout_truncated !== false
    || res.signal
    || (res.code !== 0 && res.code !== 1)
    || (res.ok !== undefined && res.ok !== (res.code === 0))
    || typeof res.stdout !== 'string'
    || !res.stdout.trim()
  ) {
    return unavailable(sha256);
  }

  let payload;
  try {
    payload = JSON.parse(res.stdout);
  } catch {
    return unavailable(sha256);
  }

  if (
    !payload
    || typeof payload !== 'object'
    || Array.isArray(payload)
    || !Object.hasOwn(payload, 'sha256')
    || payload.sha256 !== sha256
    || !Object.hasOwn(payload, 'failed')
    || !Array.isArray(payload.failed)
    || Object.keys(payload).length !== 2
  ) {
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

// The host installs single-file checkers. No code or arguments from the working
// directory, the supplied objective, or another member enter the command line.
export function loadCheck(cfg, name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(name)) {
    throw makeError('INVALID_CHECK', 'Expected a host check name.');
  }
  const rel = 'local/goal-checks/' + name + '.mjs';
  const file = validateSandboxPath(rel, cfg.appRoot).canonical;
  if (path.relative(fs.realpathSync(cfg.appRoot), file).split(path.sep).join('/') !== rel ||
      !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw makeError('CHECK_UNAVAILABLE', 'Requested host check is not installed.');
  }
  const bytes = fs.readFileSync(file);
  const revision = sha256Hex(bytes);
  const pin = process.env['COLLAB_HUB_CHECK_' + name.replaceAll('-', '_').toUpperCase() + '_SHA256'];
  if (revision !== pin) throw makeError('CHECK_NOT_PINNED', 'Host check does not match its configured SHA-256.');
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
  return { name, revision, run };
}
