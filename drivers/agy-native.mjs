import path from 'node:path';
import { makeError, parseRetryAfterSeconds, safeJsonParse } from '../core/config.mjs';
import {
  RATE_LIMIT_RE,
  runSandboxedOfficialProcess,
} from './cli.mjs';

const AGY_NATIVE_MODEL = 'gemini-4-neon-high';
const AGY_NATIVE_EFFORT = 'high';
export const AGY_NATIVE_DEFAULT_STEP_MS = 600000;
export const AGY_NATIVE_DEFAULT_TOTAL_MS = 660000;
export const AGY_NATIVE_DEFAULT_HEARTBEAT_MS = 180000;
const SAFE_AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,119}$/;

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isValidAgyConversationId(value) {
  return typeof value === 'string' && SAFE_AGY_CONVERSATION_ID_RE.test(value) && !value.includes('..');
}

export function validateAgyConversationId(sessionId) {
  if (!isValidAgyConversationId(sessionId)) {
    throw makeError('INVALID_SESSION_ID', 'Unsafe or invalid AGY conversation id');
  }
  return sessionId;
}

export function redactSecrets(input) {
  return String(input ?? '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z._-]{16,}|sk-(?:proj-|ant-)?[0-9A-Za-z_-]{16,}|gh[pousr]_[0-9A-Za-z]{20,}|xox[baprs]-[0-9A-Za-z-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, '[REDACTED]')
    .replace(/"([^"\r\n]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|token|authorization|cookie|credential)[^"\r\n]*)"\s*:\s*"[^"\r\n]{4,}"/gi, '"$1":"[REDACTED]"')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|token|authorization|cookie)\s*([:=])\s*(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s,;}"']{6,})/gi, '$1$2[REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

const ERROR_TEXT_KEYS = ['message', 'detail', 'reason', 'code', 'status'];
const ERROR_SIGNAL_KEYS = ['code', 'status', 'status_code', 'statusCode', 'http_status', 'httpStatus', 'error_code', 'errorCode'];
const RETRY_FIELDS = [
  ['retry_after_s', 1], ['retryAfterS', 1], ['retry_after_seconds', 1], ['retryAfterSeconds', 1],
  ['retry_after', 1], ['retryAfter', 1], ['retry_after_ms', 0.001], ['retryAfterMs', 0.001],
];
const DENIED_ACTION_KEYS = ['tool', 'action', 'name', 'type'];
const ALLOWED_DENIED_TOOLS = new Set([
  'read_file', 'write_file', 'edit_file', 'delete_file', 'list_dir',
  'list_files', 'search_files', 'find_files', 'grep', 'glob',
  'command', 'run_command', 'shell', 'bash', 'exec',
  'web_fetch', 'web_search', 'network', 'mcp',
]);
const READ_PATH_KEYS = ['path', 'file_path', 'filePath'];
const READ_ARG_KEYS = ['input', 'args'];
const WIN32_ABS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const POSIX_DRIVE_PREFIX_RE = /^\/[A-Za-z]:(?:\/|$)/;
const DENIED_SIGNAL_KEYS = ['code', 'status', 'error_code', 'errorCode', 'outcome', 'decision', 'verdict'];
const MODEL_KEYS = ['model', 'model_id', 'modelId', 'model_name', 'modelName'];
const SESSION_ID_KEYS = ['conversation_id', 'conversationId', 'session_id', 'sessionId'];
const DENIED_SIGNAL_RE = /(?:^|[\s:./_-])(?:denied|permission[\s_-]*denied|forbidden)(?:$|[\s:./_-])/i;
const DENIED_CAMEL_RE = /(?:^|[a-z])(?:Denied|Forbidden)(?:$|[^a-z])/;
const OK_CODE_RE = /^(?:ok|success|succeeded|completed|none)$/i;
const FAILURE_STATUS_RE = /(?:^|[_:-])(?:fail(?:ed|ure)?|cancell?ed|aborted)$|^(?:error(?:ed)?)$/i;
const FAILURE_DETAIL_KEYS = ['message', 'detail', 'reason'];
const META_SUBKEYS = ['metadata', 'config', 'message', 'session'];
const NATIVE_SANDBOX_PROFILES = new Set(['implement', 'strict']);
const RECOVERABLE_SESSION_ERROR_CODES = new Set([
  'RATE_LIMITED', 'TIMEOUT_STEP', 'TIMEOUT_TOTAL', 'TIMEOUT_HEARTBEAT',
  'CLI_EXIT_FAILED', 'AGY_MISSING_RESULT', 'AGY_STREAM_ERROR',
  'AGY_RESULT_ERROR', 'AGY_PERMISSION_DENIED', 'AGY_EMPTY_RESPONSE',
]);
const FAILURE_FLAGS = [
  ['success', false, 'success=false'], ['ok', false, 'ok=false'], ['failed', true, 'failed=true'],
  ['is_error', true, 'is_error=true'], ['isError', true, 'is_error=true'],
];
const CODE_CHECK_GROUPS = [
  { keys: ['status_code', 'statusCode', 'http_status', 'httpStatus'], allowZero: false, allow2xx: true },
  { keys: ['code'], allowZero: true, allow2xx: true },
  { keys: ['error_code', 'errorCode'], allowZero: true, allow2xx: false },
];
const STRUCTURED_RATE_LIMIT_RE = /(?:^|[\s:./_-])(?:429|too[\s_-]*many[\s_-]*requests|rate[\s_-]*limit(?:ed|[\s_-]*exceeded)?|resource[\s_-]*exhausted|quota[\s_-]*exceeded)(?:$|[\s:./_-])/i;
const RATE_LIMIT_TYPE_RE = /^(?:(?:http[_-]?)?429|overloaded[_-]?error|(?:too[_-]?many[_-]?requests|rate[_-]?limit(?:ed|[_-]?exceeded)?|usage[_-]?limit(?:[_-]?exceeded)?|resource[_-]?exhausted|quota[_-]?(?:exceeded|exhausted))(?:[_-]?error)?)$/i;

function pickFirstString(obj, keys) {
  if (!isPlainObject(obj)) return '';
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null && String(v).trim()) return String(v).trim();
  }
  return '';
}

function extractErrorDetail(raw) {
  if (typeof raw === 'string') return raw;
  return pickFirstString(raw, ERROR_TEXT_KEYS);
}

function toPositiveSec(n) {
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.round(n)) : null;
}

function parsePositiveSeconds(value, scale = 1) {
  if (typeof value === 'number') return toPositiveSec(value * scale);
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return toPositiveSec(Number(s) * scale);
  return parseRetryAfterSeconds(`retry-after: ${s}`);
}

function extractStructuredRetryAfter(sources) {
  let best = null;
  for (const obj of sources) {
    if (!isPlainObject(obj)) continue;
    for (const [key, scale] of RETRY_FIELDS) {
      const sec = parsePositiveSeconds(obj[key], scale);
      if (sec && (!best || sec > best)) best = sec;
    }
  }
  return best;
}

function isRateLimitSignal(v) {
  if (v === 429) return true;
  if (typeof v !== 'string') return false;
  return RATE_LIMIT_RE.test(v) || STRUCTURED_RATE_LIMIT_RE.test(v);
}

function isRateLimitType(v) {
  return typeof v === 'string' && RATE_LIMIT_TYPE_RE.test(v.trim());
}

function hasStructuredRateLimit(sources) {
  return sources.some((obj) => isPlainObject(obj) && (
    ERROR_SIGNAL_KEYS.some((k) => isRateLimitSignal(obj[k])) || isRateLimitType(obj.type)
  ));
}

function resolveRawErrorText(rawError, extraSources) {
  const direct = extractErrorDetail(rawError);
  if (direct) return direct;
  return extraSources.map(extractErrorDetail).find(Boolean) || '';
}

function classifyAgyError(rawError, fallbackCode, extraSources = [], retrySources = extraSources) {
  const sources = [rawError, ...extraSources].filter(isPlainObject);
  const rawText = resolveRawErrorText(rawError, extraSources);
  const is429 = RATE_LIMIT_RE.test(rawText) || hasStructuredRateLimit(sources);
  const retryAfter = is429
    ? (Math.max(extractStructuredRetryAfter([rawError, ...retrySources]) || 0, parseRetryAfterSeconds(rawText) || 0) || null)
    : null;
  const safeDetail = redactSecrets(rawText).slice(0, 320) || fallbackCode;
  const extra = retryAfter ? { is429, retry_after_s: retryAfter } : { is429 };
  return makeError(is429 ? 'RATE_LIMITED' : fallbackCode, safeDetail, extra);
}

function normalizeDeniedToolName(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const norm = raw.trim().toLowerCase();
  return ALLOWED_DENIED_TOOLS.has(norm) ? norm : 'unknown';
}

function extractDeniedActionLabel(item) {
  const raw = typeof item === 'string' ? item : pickFirstString(item, DENIED_ACTION_KEYS);
  return normalizeDeniedToolName(raw);
}

function summarizeDeniedActions(actions) {
  const labels = [];
  let hasReadFile = false;
  for (const item of actions) {
    const clean = extractDeniedActionLabel(item);
    if (clean === 'read_file') hasReadFile = true;
    if (labels.length < 5 && !labels.includes(clean)) labels.push(clean);
  }
  return { summary: labels.join(', '), hasReadFile };
}

function detectAbsolutePathFlavor(p) {
  if (typeof p !== 'string' || !p || /[\0\r\n]/.test(p)) return null;
  if (WIN32_ABS_DRIVE_RE.test(p)) return p.slice(2).includes(':') ? null : 'win32';
  if (p.startsWith('/')) {
    return (p.startsWith('//') || p.includes('\\') || POSIX_DRIVE_PREFIX_RE.test(p)) ? null : 'posix';
  }
  return null;
}

function collectReadPathContainers(roots) {
  const containers = [];
  for (const root of roots) {
    if (!isPlainObject(root)) continue;
    containers.push(root);
    for (const argKey of READ_ARG_KEYS) {
      if (isPlainObject(root[argKey])) containers.push(root[argKey]);
    }
  }
  return containers;
}

function extractStructuredReadPath(roots) {
  let found = null;
  for (const obj of collectReadPathContainers(roots)) {
    for (const key of READ_PATH_KEYS) {
      if (!Object.hasOwn(obj, key)) continue;
      const val = obj[key];
      if (val === undefined || val === null) continue;
      if (typeof val !== 'string' || !val.trim()) return null;
      if (found !== null && found !== val) return null;
      found = val;
    }
  }
  return found;
}

function classifyLexicalReadScope(targetPath, cwd) {
  const cwdFlavor = detectAbsolutePathFlavor(cwd);
  const targetFlavor = detectAbsolutePathFlavor(targetPath);
  if (!cwdFlavor || !targetFlavor || cwdFlavor !== targetFlavor) return 'unknown';
  const pathImpl = cwdFlavor === 'win32' ? path.win32 : path.posix;
  const rel = pathImpl.relative(cwd, targetPath);
  if (rel === '..' || rel.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(rel)) {
    return 'outside_tree';
  }
  return 'inside_tree';
}

export function buildAgyNativeImplementArgs({ sessionId = null } = {}) {
  const args = [
    '--sandbox',
    '--mode', 'accept-edits',
    '--model', AGY_NATIVE_MODEL,
    '--effort', AGY_NATIVE_EFFORT,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
  ];
  if (sessionId !== null && sessionId !== undefined && sessionId !== '') {
    args.push('--conversation', validateAgyConversationId(sessionId));
  }
  return args;
}

export function formatAgyUserMessageLine(prompt) {
  const content = String(prompt ?? '');
  if (!content.trim()) {
    throw makeError('MISSING_PROMPT', 'AGY native implement turn requires a non-empty prompt');
  }
  return `${JSON.stringify({ event: 'user', message: { content } })}\n`;
}

function normalizeReportedModel(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().replace(/^models\//, '');
}

function getFrameContainers(frame) {
  return [frame, frame?.result, frame?.payload].filter(isPlainObject);
}

function expandMetaContainers(root) {
  return [root, ...META_SUBKEYS.map((k) => root[k]).filter(isPlainObject)];
}

function extractFrameFieldValues(frame, keys) {
  return getFrameContainers(frame)
    .flatMap(expandMetaContainers)
    .flatMap((c) => keys.map((k) => c[k]).filter((v) => v != null));
}

function findModelMismatchError(frame, expectedModel = AGY_NATIVE_MODEL) {
  for (const reported of extractFrameFieldValues(frame, MODEL_KEYS)) {
    if (normalizeReportedModel(reported) !== expectedModel) {
      const raw = typeof reported === 'string' ? reported : JSON.stringify(reported);
      const safe = redactSecrets(raw).slice(0, 80) || '<empty>';
      return makeError(
        'AGY_MODEL_MISMATCH',
        `AGY native reported model "${safe}" does not match required "${expectedModel}"`,
      );
    }
  }
  return null;
}

function inspectSessionIds(frame, currentId) {
  let seen = currentId || null;
  let observed = null;
  for (const raw of extractFrameFieldValues(frame, SESSION_ID_KEYS)) {
    if (!isValidAgyConversationId(raw)) {
      return { err: makeError('AGY_INVALID_RESULT', 'AGY native stream reported invalid conversation_id'), seen, observed: null };
    }
    if (seen && raw !== seen) {
      return {
        err: makeError(
          'AGY_SESSION_MISMATCH',
          `AGY native result conversation_id "${redactSecrets(raw)}" did not match "${redactSecrets(seen)}"`,
        ),
        seen,
        observed: null,
      };
    }
    seen = raw;
    observed = raw;
  }
  return { err: null, seen, observed };
}

function isDeniedSignal(value) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  return Boolean(s && (DENIED_SIGNAL_RE.test(s) || DENIED_CAMEL_RE.test(s)));
}

function hasDeniedFlag(obj) {
  if (!isPlainObject(obj)) return false;
  if (obj.denied === true || obj.permission_denied === true) return true;
  return DENIED_SIGNAL_KEYS.some((k) => isDeniedSignal(obj[k]));
}

function checkDeniedActions(deniedActions, cwd = null) {
  if (deniedActions === undefined || deniedActions === null) return null;
  if (!Array.isArray(deniedActions)) {
    return makeError('AGY_INVALID_RESULT', 'AGY native result denied_actions must be an array');
  }
  if (!deniedActions.length) return null;
  const { summary, hasReadFile } = summarizeDeniedActions(deniedActions);
  let detail = `AGY native execution denied ${deniedActions.length} action(s): ${summary}`;
  if (hasReadFile) {
    const scope = deniedActions.length === 1
      ? classifyLexicalReadScope(extractStructuredReadPath([deniedActions[0]]), cwd)
      : 'unknown';
    detail = `${detail} read_scope=${scope}`;
  }
  return makeError('AGY_PERMISSION_DENIED', detail, { denied_count: deniedActions.length });
}

function extractRawDeniedAction(sources) {
  for (const key of DENIED_ACTION_KEYS) {
    for (const obj of sources) {
      const val = pickFirstString(obj, [key]);
      if (val) return val;
    }
  }
  return '';
}

function makeDeniedError(raw, fallback, cwd = null, extra = null) {
  const sources = [raw, extra].filter(isPlainObject);
  const rawAction = extractRawDeniedAction(sources);
  if (!rawAction) return makeError('AGY_PERMISSION_DENIED', fallback);
  const tool = normalizeDeniedToolName(rawAction);
  if (tool !== 'read_file') return makeError('AGY_PERMISSION_DENIED', `${fallback}: ${tool}`);
  const scope = classifyLexicalReadScope(extractStructuredReadPath(sources), cwd);
  return makeError('AGY_PERMISSION_DENIED', `${fallback}: read_file read_scope=${scope}`);
}

function checkExplicitDenied(obj, fallback = 'AGY native execution denied', cwd = null, extra = null) {
  if (!isPlainObject(obj)) return null;
  return checkDeniedActions(obj.denied_actions, cwd)
    || (hasDeniedFlag(obj) ? makeDeniedError(obj, fallback, cwd, extra) : null);
}

function checkContainerDenied(obj, fallback, cwd) {
  const err = checkExplicitDenied(obj, fallback, cwd, obj.error);
  if (err) return err;
  if (isPlainObject(obj.error)) return checkExplicitDenied(obj.error, fallback, cwd, obj);
  return null;
}

function collectStrings(obj, keys) {
  if (!isPlainObject(obj)) return [];
  const out = [];
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null && typeof v !== 'object' && String(v).trim()) out.push(String(v).trim());
  }
  return out;
}

function collectErrorFieldCandidates(rawError) {
  if (!rawError) return [];
  if (typeof rawError === 'string') return rawError.trim() ? [rawError.trim()] : [];
  if (!isPlainObject(rawError)) return [];
  const texts = collectStrings(rawError, ERROR_TEXT_KEYS);
  return texts.length ? [rawError, ...texts] : [];
}

function getContainerSources(obj) {
  return isPlainObject(obj.error) ? [obj, obj.error] : [obj];
}

function isDeniedContainer(obj, frame) {
  if (obj === frame && isDeniedSignal(frame.event)) return true;
  return checkExplicitDenied(obj)?.code === 'AGY_PERMISSION_DENIED'
    || (isPlainObject(obj.error) && checkExplicitDenied(obj.error)?.code === 'AGY_PERMISSION_DENIED');
}

function checkFrameDenied(frame, fallback = 'AGY native permission denied', cwd = null) {
  for (const obj of getFrameContainers(frame)) {
    const err = checkContainerDenied(obj, fallback, cwd);
    if (err) return err;
  }
  return isDeniedSignal(frame.event) ? makeDeniedError(frame, fallback, cwd, frame.error) : null;
}

function parseNumericCode(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function isAllowedCodeValue(v, { allowZero, allow2xx }) {
  if (v == null || v === '') return true;
  const n = parseNumericCode(v);
  if (n === null) return typeof v === 'string' && OK_CODE_RE.test(v.trim());
  if (allowZero && n === 0) return true;
  return allow2xx && n >= 200 && n < 300;
}

function findFailureFlagReason(obj, prefix = 'AGY native result') {
  const hit = FAILURE_FLAGS.find(([key, badVal]) => obj[key] === badVal);
  return hit ? `${prefix} ${hit[2]}` : null;
}

function findCodeFailureReason(obj, prefix = 'AGY native result') {
  for (const group of CODE_CHECK_GROUPS) {
    const badKey = group.keys.find((key) => !isAllowedCodeValue(obj[key], group));
    if (badKey) return `${prefix} ${badKey}=${String(obj[badKey])}`;
  }
  return null;
}

function isExplicitFailureStatus(value) {
  if (value == null || value === '') return false;
  const n = parseNumericCode(value);
  if (n !== null) return n >= 400;
  if (typeof value !== 'string') return false;
  const s = value.trim();
  return Boolean(s && (FAILURE_STATUS_RE.test(s) || isDeniedSignal(s)));
}

function findStatusFailureReason(obj, prefix, { isFinal, isResultBody }) {
  if (isResultBody) return obj.status === 'SUCCESS' ? null : `${prefix} status=${String(obj.status)}`;
  const bad = isFinal ? (obj.status != null && obj.status !== 'SUCCESS') : isExplicitFailureStatus(obj.status);
  return bad ? `${prefix} status=${String(obj.status)}` : null;
}

function collectContainerFailureCandidates(obj, prefix, opts) {
  const hasError = Boolean(obj.error);
  const reason = hasError ? null : (
    findStatusFailureReason(obj, prefix, opts)
    || findFailureFlagReason(obj, prefix)
    || findCodeFailureReason(obj, prefix)
  );
  if (!hasError && !reason && !opts.isFailureEvent) return [];
  const candidates = [
    ...collectErrorFieldCandidates(obj.error),
    ...collectStrings(obj, FAILURE_DETAIL_KEYS),
  ];
  if (!candidates.length && !hasError && opts.isResultBody && obj.status !== 'SUCCESS') {
    const resp = pickFirstString(obj, ['response']);
    if (resp) candidates.push(resp);
  }
  if (!candidates.length && (hasError || reason)) {
    candidates.push(hasError ? `${prefix} error` : reason);
  }
  return candidates;
}

function isExplicitSuccessContainer(obj) {
  if (typeof obj.status === 'string' && OK_CODE_RE.test(obj.status.trim())) return true;
  const statusNum = parseNumericCode(obj.status);
  if (statusNum !== null && statusNum >= 200 && statusNum < 300) return true;
  if (FAILURE_FLAGS.some(([key, badVal]) => obj[key] === !badVal)) return true;
  return CODE_CHECK_GROUPS.some((group) => group.keys.some((k) => obj[k] != null && obj[k] !== '' && isAllowedCodeValue(obj[k], group)));
}

function collectContainerErrors(obj, frame, { isFinal, prefix, fallbackCode, rootFailureEvent, rootDenied }) {
  const containerSources = getContainerSources(obj);
  const retrySources = (obj !== frame && !rootDenied && !isExplicitSuccessContainer(frame))
    ? [...containerSources, frame]
    : containerSources;
  const errors = [];
  if (hasStructuredRateLimit(containerSources)) {
    const primary = hasStructuredRateLimit([obj.error]) ? obj.error : obj;
    errors.push(classifyAgyError(primary, fallbackCode, containerSources, retrySources));
  }
  if (isDeniedContainer(obj, frame)) return errors;
  const isFailureEvent = rootFailureEvent && (obj === frame || (!rootDenied && !isExplicitSuccessContainer(obj)));
  const candidates = collectContainerFailureCandidates(obj, prefix, {
    isFinal,
    isResultBody: isFinal && obj === frame.result,
    isFailureEvent,
  });
  for (const raw of candidates) errors.push(classifyAgyError(raw, fallbackCode, containerSources, retrySources));
  return errors;
}

function validateFrameFailure(frame, { isFinal = frame.event === 'result' } = {}) {
  const fallbackCode = isFinal ? 'AGY_RESULT_ERROR' : 'AGY_STREAM_ERROR';
  const prefix = isFinal ? 'AGY native result' : `AGY native ${frame.event}`;
  const rootFailureEvent = !isFinal && FAILURE_STATUS_RE.test(frame.event.trim());
  const rootDenied = isDeniedContainer(frame, frame);
  const errors = getFrameContainers(frame).flatMap((obj) => (
    collectContainerErrors(obj, frame, { isFinal, prefix, fallbackCode, rootFailureEvent, rootDenied })
  ));
  if (rootFailureEvent && !rootDenied && !errors.length) {
    errors.push(classifyAgyError(prefix, fallbackCode, getContainerSources(frame)));
  }
  return preferRateLimitError(errors) || errors[0] || null;
}

function validateResultPayload(payload, outerFrame, state, expectedModel) {
  const modelErr = findModelMismatchError(outerFrame, expectedModel);
  if (modelErr) return modelErr;
  if (!isValidAgyConversationId(payload.conversation_id)) {
    return makeError('AGY_INVALID_RESULT', 'AGY native result missing or invalid conversation_id');
  }
  const sess = inspectSessionIds(outerFrame, state.seenSessionId);
  if (sess.err) return sess.err;
  state.seenSessionId = sess.seen;
  if (typeof payload.response !== 'string' || !payload.response.trim()) {
    return makeError('AGY_EMPTY_RESPONSE', 'AGY native result returned empty response');
  }
  return null;
}

function parseValidFrame(state, line) {
  const frame = safeJsonParse(line, null);
  if (isPlainObject(frame) && typeof frame.event === 'string' && frame.event.trim()) return frame;
  state.invalidLines += 1;
  return null;
}

function trackFrameMetadata(state, frame, expectedModel) {
  state.modelError ||= findModelMismatchError(frame, expectedModel);
  if (!state.sessionError) {
    const sess = inspectSessionIds(frame, state.seenSessionId);
    if (sess.err) state.sessionError = sess.err;
    else {
      state.seenSessionId = sess.seen;
      if (sess.observed) state.observedSessionId = sess.observed;
    }
  }
}

function preferRateLimitError(errors) {
  let best = null;
  for (const err of errors) {
    if (!err || !err.is429) continue;
    if (!best || (err.retry_after_s || 0) > (best.retry_after_s || 0)) best = err;
  }
  return best;
}

function formatNonZeroExitDiagnostic(res) {
  const stderr = res?.stderr ? String(res.stderr).trim() : '';
  if (stderr) return stderr.slice(-2000);
  if (res?.signal) return `AGY native exited with signal ${String(res.signal)}`;
  return `AGY native exited with code ${res?.code ?? 'unknown'}`;
}

function finalizeNonZeroExit(state, res) {
  const exitErr = classifyAgyError(formatNonZeroExitDiagnostic(res), 'CLI_EXIT_FAILED');
  const rateLimited = preferRateLimitError([state.streamError, state.resultError, exitErr]);
  if (rateLimited) return rateLimited;
  return [state.resultError, state.permissionError, state.streamError, exitErr].find(Boolean);
}

function findRecordedError(state) {
  const rateLimited = preferRateLimitError([state.streamError, state.resultError]);
  if (rateLimited) return rateLimited;
  const dupErr = state.duplicateResult
    ? makeError('AGY_DUPLICATE_RESULT', 'AGY native stream emitted duplicate result events')
    : null;
  return [state.streamError, state.permissionError, dupErr, state.resultError, state.modelError, state.sessionError].find(Boolean) || null;
}

function findStreamIntegrityError(state, res) {
  if (state.invalidLines > 0) {
    return makeError('AGY_INVALID_STREAM', `AGY native stream emitted ${state.invalidLines} invalid JSON line(s)`);
  }
  if (state.resultCount === 0 || !state.finalResult) {
    const stderr = res.stderr ? String(res.stderr) : '';
    return RATE_LIMIT_RE.test(stderr)
      ? classifyAgyError(stderr, 'AGY_MISSING_RESULT')
      : makeError('AGY_MISSING_RESULT', 'AGY native stream exited without final result event');
  }
  return null;
}

function recordDeniedOrResultError(state, err) {
  if (err.code === 'AGY_PERMISSION_DENIED') state.permissionError ||= err;
  else state.resultError = err;
}

function handleResultFrame(state, outerFrame, expectedModel, failureErr = null, cwd = null) {
  const payload = outerFrame.result;
  const deniedErr = checkFrameDenied(outerFrame, isPlainObject(payload) ? 'AGY native execution denied' : 'AGY native permission denied', cwd);
  if (deniedErr) { recordDeniedOrResultError(state, deniedErr); return; }
  if (!isPlainObject(payload)) {
    state.resultError = makeError('AGY_INVALID_RESULT', 'AGY native result event missing valid result object');
    return;
  }
  const err = failureErr || validateResultPayload(payload, outerFrame, state, expectedModel);
  if (err) { state.resultError = err; return; }
  state.finalResult = { conversation_id: payload.conversation_id, response: payload.response.trim() };
}

function createAgyNativeStreamParser({ expectedSessionId = null, expectedModel = AGY_NATIVE_MODEL, cwd = null } = {}) {
  const state = {
    invalidLines: 0, streamError: null, permissionError: null,
    modelError: null, sessionError: null, seenSessionId: expectedSessionId || null,
    observedSessionId: null, resultCount: 0, duplicateResult: false,
    invalidReceipt: false, resultError: null, finalResult: null,
  };

  function handleResultEvent(frame, failureErr) {
    if (state.duplicateResult) {
      const deniedErr = checkFrameDenied(frame, 'AGY native permission denied', cwd);
      if (deniedErr?.code === 'AGY_PERMISSION_DENIED') state.permissionError ||= deniedErr;
      return;
    }
    handleResultFrame(state, frame, expectedModel, failureErr, cwd);
  }

  function pushLine(rawLine) {
    const line = rawLine == null ? '' : String(rawLine).trim();
    if (!line) return;
    const frame = parseValidFrame(state, line);
    if (!frame) return;
    trackFrameMetadata(state, frame, expectedModel);
    if (frame.event === 'result') {
      state.resultCount += 1;
      if (state.resultCount > 1) state.duplicateResult = true;
      if (frame.result !== undefined && !isPlainObject(frame.result)) state.invalidReceipt = true;
    }
    const failureErr = validateFrameFailure(frame);
    if (failureErr?.is429) {
      state.streamError = preferRateLimitError([state.streamError, failureErr]);
      return;
    }
    if (frame.event === 'result') { handleResultEvent(frame, failureErr); return; }
    const deniedErr = checkFrameDenied(frame, 'AGY native permission denied', cwd);
    if (deniedErr) { state.permissionError ||= deniedErr; return; }
    if (failureErr) {
      state.streamError ||= failureErr;
    }
  }

  function getVerifiedSessionId() {
    if (
      state.modelError || state.sessionError || state.duplicateResult
      || state.invalidReceipt || state.invalidLines > 0
      || state.resultError?.code === 'AGY_INVALID_RESULT'
    ) {
      return null;
    }
    return isValidAgyConversationId(state.observedSessionId) ? state.observedSessionId : null;
  }

  function finalize(res) {
    if (res.code !== 0) throw finalizeNonZeroExit(state, res);
    const err = findRecordedError(state) || findStreamIntegrityError(state, res);
    if (err) throw err;
    return state.finalResult;
  }

  return { pushLine, finalize, getVerifiedSessionId };
}

function isRecoverableSessionError(err) {
  return Boolean(err && (err.is429 || RECOVERABLE_SESSION_ERROR_CODES.has(err.code)));
}

function validateNativeSandboxProfile(sandboxProfile) {
  if (sandboxProfile === null || sandboxProfile === undefined) return null;
  if (sandboxProfile === 'review') {
    throw makeError('SANDBOX_PROFILE_CONFLICT', 'AGY native implement cannot run under read-only sandbox profile "review"; use "implement" or AGY ACP review');
  }
  if (typeof sandboxProfile !== 'string' || !NATIVE_SANDBOX_PROFILES.has(sandboxProfile)) {
    throw makeError('INVALID_SANDBOX_PROFILE', 'AGY native implement sandboxProfile must be "implement", "strict", or null');
  }
  return sandboxProfile;
}

export async function runAgyNativeImplementTurn({
  cwd, prompt, intent = 'implement', sessionId = null, cfg = null, trackKey = null,
  sandboxProfile = null, onSpawn = null, onExternalRef = null,
  stepMs = AGY_NATIVE_DEFAULT_STEP_MS, totalMs = AGY_NATIVE_DEFAULT_TOTAL_MS,
  heartbeatMs = AGY_NATIVE_DEFAULT_HEARTBEAT_MS, scheduleToStartMs = 15000,
} = {}) {
  if (intent !== 'implement') {
    throw makeError('INTENT_UNSUPPORTED', 'AGY native Neon transport supports implement intent only; use AGY ACP for review/plan');
  }
  const validatedSandboxProfile = validateNativeSandboxProfile(sandboxProfile);
  const hasRequestedSession = sessionId !== null && sessionId !== undefined && sessionId !== '';
  const requestedSessionId = hasRequestedSession ? validateAgyConversationId(sessionId) : null;
  const args = buildAgyNativeImplementArgs({ sessionId: requestedSessionId });
  const stdinLine = formatAgyUserMessageLine(prompt);
  const parser = createAgyNativeStreamParser({
    expectedSessionId: requestedSessionId,
    expectedModel: AGY_NATIVE_MODEL,
    cwd,
  });

  const preserveVerifiedSession = (err) => {
    const verifiedSessionId = parser.getVerifiedSessionId();
    if (!verifiedSessionId || !isRecoverableSessionError(err)) return;
    if (!requestedSessionId && typeof onExternalRef === 'function') {
      try { onExternalRef({ session_id: verifiedSessionId }); } catch { /* preserve original failure */ }
    }
    if (err && typeof err === 'object' && !err.session_id) {
      err.session_id = verifiedSessionId;
    }
  };

  try {
    const { res, enforcement } = await runSandboxedOfficialProcess('agy', args, {
      cwd,
      cfg,
      trackKey,
      sandboxProfile: validatedSandboxProfile,
      forbidShellShim: true,
      shellShimMessage: 'AGY native implement requires direct executable binary without shell shim',
      hasNativeSandbox: true,
      isCloudCli: true,
      stdinText: stdinLine,
      keepStdinOpen: false,
      stepMs: stepMs ?? AGY_NATIVE_DEFAULT_STEP_MS,
      totalMs: totalMs ?? AGY_NATIVE_DEFAULT_TOTAL_MS,
      heartbeatMs: heartbeatMs ?? AGY_NATIVE_DEFAULT_HEARTBEAT_MS,
      scheduleToStartMs: scheduleToStartMs ?? 15000,
      onSpawn: onSpawn ? ({ pid, pid_start_time }) => onSpawn({ pid, pid_start_time }) : null,
      onStdoutLine: (line) => parser.pushLine(line),
    });
    const finalResult = parser.finalize(res);
    return {
      ok: true,
      session_id: finalResult.conversation_id,
      sandbox_enforcement: enforcement,
      text: finalResult.response,
    };
  } catch (err) {
    preserveVerifiedSession(err);
    throw err;
  }
}
