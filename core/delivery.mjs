import { sha256Hex } from './config.mjs';
import { parseSafeVerifyCmd, runSandboxedCommand } from './workflow.mjs';

const OS_ENFORCED_RE = /^os_enforced(?::[A-Za-z0-9._-]+)?$/;
const PASS_STATUSES = new Set(['passed', 'pass', 'ok']);
const REVISE_STATUSES = new Set(['revise', 'failed', 'fail']);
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

function hasPayloadConflict(payload, code) {
  const passed = code === 0;
  if (Object.hasOwn(payload, 'ok') && payload.ok !== passed) return true;
  if (Object.hasOwn(payload, 'passed') && payload.passed !== passed) return true;
  if (Object.hasOwn(payload, 'status')) {
    if (typeof payload.status !== 'string') return true;
    const allowed = passed ? PASS_STATUSES : REVISE_STATUSES;
    if (!allowed.has(payload.status)) return true;
  }
  return false;
}

export async function checkDelivery({ text, verifyCmd, projectDir, cfg } = {}) {
  if (typeof text !== 'string' || !text.trim()) return unavailable();
  const sha256 = sha256Hex(text);

  if (typeof verifyCmd !== 'string' || !verifyCmd.trim()) return unavailable(sha256);
  if (typeof projectDir !== 'string' || !projectDir.trim()) return unavailable(sha256);

  let parsedCmd;
  try {
    parsedCmd = parseSafeVerifyCmd(verifyCmd);
  } catch {
    return unavailable(sha256);
  }
  if (
    !parsedCmd
    || typeof parsedCmd.exe !== 'string'
    || !parsedCmd.exe
    || !Array.isArray(parsedCmd.args)
    || !parsedCmd.args.every((arg) => typeof arg === 'string')
  ) {
    return unavailable(sha256);
  }

  const argv = [parsedCmd.exe, ...parsedCmd.args];
  let res;
  try {
    res = await runSandboxedCommand({
      cwd: projectDir,
      commandArgs: argv,
      stdinText: text,
      sandboxProfile: 'strict',
      cfg: cfg ?? undefined,
    });
  } catch {
    return unavailable(sha256);
  }

  if (
    !res
    || typeof res !== 'object'
    || !isOsEnforced(res.enforcement)
    || res.stdout_truncated === true
    || (res.stdout_truncated !== undefined && typeof res.stdout_truncated !== 'boolean')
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
    || hasPayloadConflict(payload, res.code)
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
