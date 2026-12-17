import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findOnPath, makeError, parseRetryAfterSeconds, safeJsonParse } from '../core/config.mjs';
import { runProcess } from '../core/proc.mjs';
import { applyOsSandboxWrapper, buildIsolatedEnv } from '../core/sandbox.mjs';

export { applyOsSandboxWrapper };

const execFileAsync = promisify(execFile);
const CLI_PROBE_CACHE = new Map();
const CLI_PROBE_TTL_MS = 5 * 60 * 1000;

export function invalidateCliProbeCache(protocol = null) {
  if (!protocol) { CLI_PROBE_CACHE.clear(); return; }
  for (const k of CLI_PROBE_CACHE.keys()) {
    if (k.startsWith(`${protocol}:`)) CLI_PROBE_CACHE.delete(k);
  }
}

export const RATE_LIMIT_RE = /\b429\b|rate.?limit|usage\s+limit|too many requests|quota\s*(?:exceeded|exhausted|limit)|overloaded_error|resource.?exhausted|purchase\s+more\s+credits|try\s+again\s+at/i;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:-]{2,120}$/;

export function unwrapWinNpmShim(exe, args) {
  if (process.platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(exe)) return { exe, args, isShellShim: false };
  try {
    const raw = fs.readFileSync(exe, 'utf8');
    const m = /"%dp0%\\([^"]+\.(?:m?js|cjs))"/i.exec(raw) || /"%~dp0\\([^"]+\.(?:m?js|cjs))"/i.exec(raw);
    if (m) {
      const script = path.resolve(path.dirname(exe), m[1]);
      if (fs.existsSync(script)) return { exe: process.execPath, args: [script, ...args], isShellShim: false };
    }
  } catch { /* fall through */ }
  return { exe: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', exe, ...args], isShellShim: true };
}

export function resolveOfficialCliBin(protocol, cfg = null, env = process.env) {
  const custom = cfg?.integrations?.cliSessionProviders?.[protocol]?.native_path;
  if (custom && fs.existsSync(custom)) return custom;
  const win = process.platform === 'win32';
  const candidates = [];
  if (win && protocol === 'agy' && env.LOCALAPPDATA) {
    candidates.push(path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
  }
  if (win && protocol === 'codex' && env.APPDATA) {
    const target = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
    if (target) {
      candidates.push(path.join(env.APPDATA, `npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-${process.arch}/vendor/${target}-pc-windows-msvc/bin/codex.exe`));
    }
  }
  for (const c of candidates) if (fs.existsSync(c)) return c;
  const fromPath = findOnPath([protocol], env);
  if (fromPath) return fromPath;
  if (win && protocol === 'claude' && env.APPDATA) {
    const claudeExe = path.join(env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    if (fs.existsSync(claudeExe)) return claudeExe;
  }
  return null;
}

export function extractCliErrorTail(res, label = 'CLI') {
  const stderr = String(res?.stderr || '').trim();
  const suffix = ` (exit=${res?.code ?? '?'}${res?.signal ? `, signal=${res.signal}` : ''})`;
  if (stderr) return `${stderr.slice(-360)}${suffix}`.slice(0, 420);
  const lines = String(res?.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const meaningful = lines.filter((l) => !/"subtype"\s*:\s*"init"/.test(l));
  const tail = (meaningful.length ? meaningful.slice(-3).join(' | ') : (lines.slice(-1)[0] || `${label} failed`));
  return `${tail.slice(-360)}${suffix}`.slice(0, 420);
}

function makeCliError(detail, fallbackCode = 'CLI_EXIT_FAILED') {
  const is429 = RATE_LIMIT_RE.test(detail);
  const retryAfter = is429 ? parseRetryAfterSeconds(detail) : null;
  const unsupported = /no longer supported for gemini code assist/i.test(detail);
  return makeError(is429 ? 'RATE_LIMITED' : (unsupported ? 'CLIENT_UNSUPPORTED' : fallbackCode), detail, {
    is429,
    ...(retryAfter ? { retry_after_s: retryAfter } : {}),
  });
}

function makeScratchDir(appRoot) {
  const base = path.join(appRoot || os.tmpdir(), 'data', 'turn-tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = path.join(base, `turn-${randomUUID().slice(0, 10)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanScratchDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 1 }); } catch { /* ignore */ }
}

export const CODEX_PINNED_MODEL = 'gpt-6.3-astra';
const CODEX_PINNED = Object.freeze({ model: CODEX_PINNED_MODEL, effort: null });
const CODEX_ASTRA_REVIEW = Object.freeze({ model: CODEX_PINNED_MODEL, effort: 'xhigh' });
const CODEX_RESUME = Object.freeze({ model: null, effort: null });
const SAFE_MODEL_META_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;

function isCodexAstraReviewEnabled(intent, env, cfg) {
  if (intent !== 'review') return false;
  const raw = env ? env.COLLAB_HUB_ASTRA_REVIEW : undefined;
  const opt = raw == null ? '' : String(raw).trim().toLowerCase();
  if (opt) return opt === '1';
  return Boolean(cfg && cfg.astraReview === true);
}

export function resolveCodexRequest(intent, cfg, env = process.env, options = null) {
  const sessionId = options?.sessionId;
  const snapshot = options?.snapshot ?? options;
  // Never force model or effort on resume; snapshot and step hash must match actual argv.
  if (sessionId) return CODEX_RESUME;
  // Only reuse an internal, immutable fresh route, never a caller-supplied model string.
  if (snapshot === CODEX_PINNED || (snapshot === CODEX_ASTRA_REVIEW && intent === 'review')) return snapshot;
  return isCodexAstraReviewEnabled(intent, env, cfg) ? CODEX_ASTRA_REVIEW : CODEX_PINNED;
}

function buildCodexArgs({ implementing, intent, sessionId, cfg, env, codexRequest }) {
  const args = ['-a', 'never', '-s', implementing ? 'workspace-write' : 'read-only'];
  if (process.platform === 'win32') args.push('-c', 'windows.sandbox="elevated"');
  if (implementing) args.push('-c', 'sandbox_workspace_write.network_access=false');
  const requested = resolveCodexRequest(intent, cfg, env, { sessionId, snapshot: codexRequest });
  if (requested.model) args.push('--model', requested.model);
  if (requested.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(requested.effort)}`);
  args.push('exec', '--json', '--ignore-user-config');
  if (!implementing) args.push('--skip-git-repo-check');
  if (sessionId) args.push('resume', sessionId);
  args.push('-');
  return args;
}

function buildClaudeArgs({ implementing, sessionId }) {
  const args = [
    '--print', '--verbose', '--output-format', 'stream-json',
    '--permission-mode', implementing ? 'dontAsk' : 'plan',
    '--safe-mode', '--restricted', '--permission-prompts', 'none', '--strict-mcp-config',
    '--tools', implementing ? 'Read,Glob,Grep,Edit,Write' : 'Read,Glob,Grep',
  ];
  if (implementing) args.push('--allowedTools', 'Read', 'Glob', 'Grep', 'Edit(./**)', 'Write(./**)');
  if (sessionId) args.push('--resume', sessionId);
  return args;
}

function buildAgyArgs({ implementing }) {
  if (implementing) throw makeError('INTENT_UNSUPPORTED', 'AGY ACP supports read-only review/plan intent only');
  return ['--sandbox', '--mode', 'plan', 'acp', '--include-default-customizations=false'];
}

const OFFICIAL_ARG_BUILDERS = Object.freeze({
  codex: buildCodexArgs,
  claude: buildClaudeArgs,
  agy: buildAgyArgs,
});

export function buildOfficialArgs(protocol, { intent = 'review', sessionId = null, cfg = null, env = process.env, codexRequest = null } = {}) {
  const builder = OFFICIAL_ARG_BUILDERS[protocol];
  if (!builder) throw makeError('UNSUPPORTED_PROTOCOL', `Unsupported CLI protocol: ${protocol}`);
  return builder({ implementing: intent === 'implement', intent, sessionId, cfg, env, codexRequest });
}

function sanitizeObservedField(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  return SAFE_MODEL_META_RE.test(s) ? s : null;
}

function verifyCodexModelRoute(requested, observed, rawObservedModel = null) {
  const safeObserved = observed ?? { model: null, effort: null };
  if (!requested?.model) {
    return { requested, observed: safeObserved, verification: 'unknown', mismatchDetail: null };
  }
  const reported = safeObserved.model ?? rawObservedModel;
  if (!reported) {
    return { requested, observed: safeObserved, verification: 'unknown', mismatchDetail: null };
  }
  if (reported.toLowerCase() === requested.model.toLowerCase()) {
    return { requested, observed: safeObserved, verification: 'matched', mismatchDetail: null };
  }
  const display = !safeObserved.model || RATE_LIMIT_RE.test(reported)
    ? '<redacted-model>'
    : reported.replace(/[\r\n]+/g, ' ').slice(0, 80);
  return {
    requested,
    observed: safeObserved,
    verification: 'mismatch',
    mismatchDetail: `Codex reported model "${display}" does not match requested "${requested.model}"`,
  };
}

function handleCodexEvent(v, state) {
  if (v.type === 'thread.started' && v.thread_id) state.sessionId = v.thread_id;
  if (v.type === 'item.completed' && v.item?.type === 'agent_message' && v.item.text?.trim()) state.text = v.item.text;
  if (v.type === 'turn.completed') {
    if (state.completed) { state.err = makeError('DUPLICATE_TURN', 'Conflicting Codex completion receipts'); return; }
    state.completed = true;
    // Only structured turn.completed metadata, never argv, thread defaults, or assistant text.
    const rawModel = typeof v.model === 'string' && v.model.trim() ? v.model.trim() : null;
    state.rawObservedModel = rawModel;
    state.observed = {
      model: sanitizeObservedField(v.model),
      effort: sanitizeObservedField(v.reasoning_effort ?? v.model_reasoning_effort),
    };
  }
  if (v.type === 'turn.failed' || v.type === 'error') {
    const detail = String(v.error?.message || v.message || 'Codex turn failed').slice(0, 320);
    state.err = makeCliError(detail, 'PROVIDER_TURN_FAILED');
  }
}

function handleClaudeEvent(v, state) {
  if (v.type === 'system' && v.subtype === 'init' && v.session_id) state.sessionId = v.session_id;
  if (v.type === 'assistant' && Array.isArray(v.message?.content)) {
    const chunk = v.message.content.filter((p) => p.type === 'text').map((p) => p.text).join('');
    if (chunk.trim()) state.text = chunk;
  }
  if (v.type !== 'result') return;
  if (v.session_id) state.sessionId = v.session_id;
  if (v.is_error || v.subtype !== 'success') {
    const raw = Array.isArray(v.errors) && v.errors.length ? v.errors.join('; ') : (v.result || v.error || v.subtype || 'Claude turn failed');
    state.err = makeCliError(String(raw).replace(/[\r\n]+/g, ' ').slice(0, 320), 'PROVIDER_TURN_FAILED');
    return;
  }
  if (v.result?.trim()) state.text = v.result;
  state.completed = true;
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isValidAgySessionId(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function extractAgyChunkText(v) {
  const params = isPlainObject(v.params) ? v.params : null;
  const update = params && isPlainObject(params.update) ? params.update : null;
  if (!update || update.sessionUpdate !== 'agent_message_chunk') return '';
  const content = isPlainObject(update.content) ? update.content : null;
  if (!content || content.type !== 'text') return '';
  return typeof content.text === 'string' ? content.text : '';
}

function handleAgyUpdate(v, state, { refreshAgyProgress = false, refreshStep = null } = {}) {
  if (state.acpExpected !== 3 || state.err) return;
  if (Object.hasOwn(v, 'id') || Object.hasOwn(v, 'error') || Object.hasOwn(v, 'result')) return;
  if (Object.hasOwn(v, 'jsonrpc') && v.jsonrpc !== '2.0') return;
  const params = isPlainObject(v.params) ? v.params : null;
  if (!params) return;
  const hasSessionId = Object.hasOwn(params, 'sessionId');
  let matchedSession = false;
  if (hasSessionId) {
    matchedSession = isValidAgySessionId(params.sessionId)
      && isValidAgySessionId(state.sessionId)
      && params.sessionId === state.sessionId;
    if (!matchedSession) return;
  }
  const chunk = extractAgyChunkText(v);
  if (!chunk) return;
  state.text += chunk;
  if (refreshAgyProgress !== true || v.jsonrpc !== '2.0' || !matchedSession) return;
  const trimmed = chunk.trim();
  if (!trimmed) return;
  if (state.agyLastProgressChunk === null) {
    state.agyLastProgressChunk = trimmed;
    return;
  }
  if (trimmed === state.agyLastProgressChunk) return;
  state.agyLastProgressChunk = trimmed;
  if (typeof refreshStep === 'function') refreshStep();
}

function recordAgyPermissionDenied(v, state) {
  if (state.err) return;
  const params = v.params || {};
  const action = [params.action, params.tool, params.name].find((x) => typeof x === 'string' && x.trim()) || '';
  const suffix = action ? `: ${action.trim().slice(0, 60)}` : '';
  state.err = makeError('AGY_PERMISSION_DENIED', `AGY ACP permission request denied in read-only plan mode${suffix}`);
}

function handleAgyMethod(v, state, stdin, ctx) {
  if (v.method === 'session/update') handleAgyUpdate(v, state, ctx);
  const isPerm = v.method === 'session/request_permission';
  if (isPerm) recordAgyPermissionDenied(v, state);
  if (v.id == null) return;
  const reply = isPerm
    ? { jsonrpc: '2.0', id: v.id, result: { outcome: { outcome: 'cancelled' } } }
    : { jsonrpc: '2.0', id: v.id, error: { code: -32601, message: 'Unavailable' } };
  try { stdin.write(`${JSON.stringify(reply)}\n`); } catch { /* ignore */ }
}

function rejectAgyResponse(v, state, stdin) {
  const errObj = v.error;
  const msg = errObj && errObj.message ? errObj.message : 'ACP request rejected';
  if (!state.err) state.err = makeCliError(String(msg).slice(0, 320), 'ACP_FAILED');
  try { stdin.end(); } catch { /* ignore */ }
}

function advanceAgyHandshake(v, state, stdin, { cwd, prompt }) {
  if (v.id === 1) {
    const method = state.sessionId ? 'session/load' : 'session/new';
    const params = state.sessionId ? { cwd, mcpServers: [], sessionId: state.sessionId } : { cwd, mcpServers: [] };
    state.acpExpected = 2;
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method, params })}\n`);
    return;
  }
  if (v.id === 2) {
    const hasReturnedId = isPlainObject(v.result) && Object.hasOwn(v.result, 'sessionId') && v.result.sessionId !== undefined;
    const returnedId = hasReturnedId ? v.result.sessionId : undefined;
    if (state.sessionId) {
      if (hasReturnedId && (!isValidAgySessionId(returnedId) || returnedId !== state.sessionId)) {
        if (!state.err) state.err = makeError('ACP_FAILED', 'AGY ACP session/load returned mismatched sessionId');
        try { stdin.end(); } catch { /* ignore */ }
        return;
      }
    } else {
      if (!isValidAgySessionId(returnedId)) {
        if (!state.err) state.err = makeError('ACP_FAILED', 'AGY ACP session/new returned missing or invalid sessionId');
        try { stdin.end(); } catch { /* ignore */ }
        return;
      }
      state.sessionId = returnedId;
    }
    state.acpExpected = 3;
    const text = prompt == null ? '' : String(prompt);
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: state.sessionId, prompt: [{ type: 'text', text }] } })}\n`);
    return;
  }
  if (v.id === 3) {
    state.acpExpected = 4;
    state.completed = v.result.stopReason === 'end_turn';
    stdin.end();
  }
}

function handleAgyEvent(v, state, stdin, ctx) {
  if (v.method) { handleAgyMethod(v, state, stdin, ctx); return; }
  if (v.id !== state.acpExpected) return;
  if (v.error || !v.result) { rejectAgyResponse(v, state, stdin); return; }
  advanceAgyHandshake(v, state, stdin, ctx);
}

export async function runSandboxedOfficialProcess(protocol, args, {
  cwd,
  cfg = null,
  trackKey = null,
  sandboxProfile = null,
  forbidShellShim = false,
  shellShimMessage = null,
  hasNativeSandbox = true,
  isCloudCli = true,
  stdinText = null,
  keepStdinOpen = false,
  stepMs = 180000,
  totalMs = 300000,
  heartbeatMs = 90000,
  scheduleToStartMs = 15000,
  onSpawn = null,
  onStdoutLine = null,
  onStderrChunk = null,
} = {}) {
  const exe = resolveOfficialCliBin(protocol, cfg);
  if (!exe) throw makeError('CLI_NOT_FOUND', `Official ${protocol} CLI executable not found`);
  const unwrapped = unwrapWinNpmShim(exe, args);
  if (forbidShellShim && unwrapped.isShellShim) {
    throw makeError(
      'CLI_SHELL_SHIM_FORBIDDEN',
      shellShimMessage || `Official ${protocol} CLI requires direct executable binary without shell shim`,
    );
  }

  let scratch = null;
  let finalCmd = null;
  try {
    scratch = makeScratchDir(cfg?.appRoot);
    const env = buildIsolatedEnv(protocol, scratch);
    finalCmd = applyOsSandboxWrapper(unwrapped.exe, unwrapped.args, {
      sandboxProfile,
      cwd,
      scratchDir: scratch,
      env,
      cfg,
      isCloudCli,
      hasNativeSandbox,
      sourcePaths: [exe],
    });
    const res = await runProcess(finalCmd.exe, finalCmd.args, {
      cwd,
      env,
      trackKey,
      stepMs,
      totalMs,
      heartbeatMs,
      scheduleToStartMs,
      stdinText,
      keepStdinOpen,
      onSpawn,
      onStdoutLine,
      onStderrChunk,
    });
    return { res, enforcement: finalCmd?.enforcement || 'none' };
  } finally {
    try { finalCmd?.cleanup?.(); } catch { /* ignore */ }
    if (scratch) cleanScratchDir(scratch);
  }
}

function requiresStrictReceipt(protocol, intent) {
  return protocol === 'agy' || (protocol === 'codex' && intent !== 'implement');
}

function assertOfficialTurnCompleted(protocol, intent, state, res) {
  if (state.err) throw state.err;
  if (res.code !== 0) throw makeCliError(extractCliErrorTail(res, protocol), 'CLI_EXIT_FAILED');
  const text = state.text.trim();
  if (requiresStrictReceipt(protocol, intent)) {
    if (!state.completed) throw makeError('INCOMPLETE_TURN', `${protocol} exited without completion receipt`);
    if (!text) throw makeError('EMPTY_RESPONSE', `${protocol} exited with empty response`);
    return text;
  }
  if (!state.completed && !text) throw makeError('INCOMPLETE_TURN', `${protocol} exited without completion receipt`);
  return text;
}

export async function runOfficialCliTurn(protocol, {
  cwd, prompt, intent = 'review', sessionId = null, cfg = null, trackKey = null,
  sandboxProfile = null, onSpawn = null, stepMs = 180000, totalMs = 300000, heartbeatMs = 90000,
  scheduleToStartMs = 15000, codexRequest = null, refreshAgyProgress = false,
} = {}) {
  const requested = protocol === 'codex'
    ? resolveCodexRequest(intent, cfg, process.env, { sessionId, snapshot: codexRequest })
    : null;
  const args = buildOfficialArgs(protocol, { intent, sessionId, cfg, codexRequest: requested });
  const state = {
    sessionId: sessionId || null,
    text: '',
    completed: false,
    acpExpected: 1,
    agyLastProgressChunk: null,
    err: null,
    observed: null,
    rawObservedModel: null,
  };
  const { res, enforcement } = await runSandboxedOfficialProcess(protocol, args, {
    cwd,
    cfg,
    trackKey,
    sandboxProfile,
    hasNativeSandbox: true,
    isCloudCli: true,
    stdinText: protocol === 'agy' ? null : String(prompt || ''),
    keepStdinOpen: protocol === 'agy',
    stepMs,
    totalMs,
    heartbeatMs,
    scheduleToStartMs,
    onSpawn: ({ pid, pid_start_time, child, refined }) => {
      onSpawn?.({ pid, pid_start_time });
      // Critical #4: NEVER send duplicate ACP initialize on async refined start_time callback!
      if (!refined && protocol === 'agy') {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'CollabHub', version: '11' } } })}\n`);
      }
    },
    onStdoutLine: (line, stdin, refreshStep) => {
      if (!line.trim()) return;
      const v = safeJsonParse(line, null);
      if (!isPlainObject(v)) return;
      if (protocol === 'codex') handleCodexEvent(v, state);
      else if (protocol === 'claude') handleClaudeEvent(v, state);
      else if (protocol === 'agy') handleAgyEvent(v, state, stdin, { cwd, prompt, refreshAgyProgress: refreshAgyProgress === true, refreshStep });
    },
  });
  // This validates provider errors, process exit and completion before accepting any text.
  const text = assertOfficialTurnCompleted(protocol, intent, state, res);
  let modelRoute = null;
  if (requested) {
    const routeCheck = verifyCodexModelRoute(requested, state.observed, state.rawObservedModel);
    modelRoute = {
      requested: routeCheck.requested,
      observed: routeCheck.observed,
      verification: routeCheck.verification,
    };
    if (routeCheck.verification === 'mismatch') {
      throw makeError('MODEL_MISMATCH', routeCheck.mismatchDetail, { is429: false, model_route: modelRoute });
    }
  }
  return {
    ok: true, session_id: state.sessionId, sandbox_enforcement: enforcement, text,
    ...(modelRoute ? { model_route: modelRoute } : {}),
  };
}

export async function runGeminiCliTurn({
  cwd, prompt, intent = 'review', sessionId = null, trackKey = null, cfg = null,
  sandboxProfile = null, onSpawn = null, stepMs = 180000, totalMs = 300000, execRunner = null,
} = {}) {
  const runner = execRunner || ((e, a, o) => runProcess(e, a, o));
  const exe = execRunner ? 'gemini' : findOnPath(['gemini'], process.env);
  if (!exe) throw makeError('CLI_NOT_FOUND', 'Official gemini CLI executable not found');
  const mode = intent === 'implement' ? 'auto_edit' : 'plan';
  const args = ['-p', '', '--approval-mode', mode, '-o', 'json'];
  if (sessionId) {
    if (!SAFE_SESSION_ID_RE.test(String(sessionId))) throw makeError('INVALID_SESSION_ID', `Unsafe Gemini session id: "${sessionId}"`);
    args.push('--resume', String(sessionId));
  }
  const scratch = makeScratchDir(cfg?.appRoot);
  const env = buildIsolatedEnv('gemini', scratch);
  let finalCmd = null;
  try {
    const unwrapped = execRunner ? { exe, args } : unwrapWinNpmShim(exe, args);
    finalCmd = applyOsSandboxWrapper(unwrapped.exe, unwrapped.args, { sandboxProfile, cwd, scratchDir: scratch, env, cfg, isCloudCli: true, hasNativeSandbox: false, sourcePaths: [exe] });
    const res = await runner(finalCmd.exe, finalCmd.args, { cwd, env, stdinText: String(prompt || ''), trackKey, onSpawn, stepMs, totalMs });
    if (res.code !== 0) throw makeCliError(extractCliErrorTail(res, 'gemini'), 'CLI_EXIT_FAILED');
    const parsed = safeJsonParse(String(res.stdout || '').trim(), null);
    const text = String(parsed?.response ?? parsed?.text ?? parsed?.result ?? res.stdout ?? '').trim();
    return { ok: true, session_id: parsed?.session_id || sessionId || null, sandbox_enforcement: finalCmd?.enforcement || 'none', text: text.slice(0, 32000) };
  } finally {
    finalCmd?.cleanup?.();
    cleanScratchDir(scratch);
  }
}

function isGeminiPersonalAuthSunset(env = process.env) {
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) return false;
  try {
    const homeDir = env.HOME || env.USERPROFILE || os.homedir();
    const settings = safeJsonParse(fs.readFileSync(path.join(homeDir, '.gemini', 'settings.json'), 'utf8'), null);
    const authType = settings?.security?.auth?.selectedType || settings?.selectedAuthType || '';
    return String(authType).toLowerCase() === 'oauth-personal';
  } catch { return false; }
}

export async function probeOfficialCli(protocol, cfg = null, { force = false, env = process.env } = {}) {
  const exe = protocol === 'gemini' ? findOnPath(['gemini'], env) : resolveOfficialCliBin(protocol, cfg, env);
  if (!exe) return { status: 'offline', available: false, detail: `${protocol} not found` };
  if (protocol === 'gemini' && isGeminiPersonalAuthSunset(env)) {
    return { status: 'needs_auth', available: false, path: exe, detail: 'gemini-cli oauth-personal deprecated by Google; use agy or set GEMINI_API_KEY' };
  }
  const cacheKey = `${protocol}:${exe}`;
  const cached = CLI_PROBE_CACHE.get(cacheKey);
  if (!force && cached && (Date.now() - cached.ts) < CLI_PROBE_TTL_MS) return cached.res;

  const w = unwrapWinNpmShim(exe, ['--version']);
  try {
    const { stdout, stderr } = await execFileAsync(w.exe, w.args, { timeout: 10000, windowsHide: true, encoding: 'utf8' });
    const version = (stdout || stderr || '').trim().split(/\r?\n/)[0].slice(0, 120);
    const res = { status: 'online', available: true, path: exe, detail: version || `${protocol} ready` };
    CLI_PROBE_CACHE.set(cacheKey, { ts: Date.now(), res });
    return res;
  } catch (err) {
    const detail = String(err.stderr || err.stdout || err.message || `${protocol} probe failed`).trim().split(/\r?\n/).slice(-1)[0].slice(0, 200);
    return { status: 'offline', available: false, path: exe, detail };
  }
}
