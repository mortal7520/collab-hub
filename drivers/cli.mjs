import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findOnPath, makeError, parseRetryAfterSeconds, safeJsonParse } from '../core/config.mjs';
import { runProcess } from '../core/proc.mjs';
import {
  buildIsolatedEnv, buildNativeBwrapArgs, buildWindowsSrtExecArgs, buildWslBwrapArgs,
  grantWindowsSrtWriteRoots, pickSrtEnvOverlay, prepareSandboxExecution, releaseWindowsSrtWriteRoots,
} from '../core/sandbox.mjs';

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

export function applyOsSandboxWrapper(exe, args, { sandboxProfile, cwd, scratchDir, env, cfg, probeResult = null, skipAclGrant = false } = {}) {
  if (!sandboxProfile) return { exe, args, cleanup: null };
  const prep = prepareSandboxExecution({ profileName: sandboxProfile, cwd, scratchDir, cfg, probeResult });
  if (prep.backend === 'srt-win' && prep.srt_win) {
    // Forward safe non-secret proxy/CA/config/TEMP vars via --env (never expose raw *_API_KEY on CLI command lines)
    const envOverlay = pickSrtEnvOverlay(env);
    let grantedRoots = [];
    let cleanup = null;
    if (prep.write_roots.length > 0 && prep.sandbox_sid) {
      if (!skipAclGrant) {
        grantWindowsSrtWriteRoots({ srtWinPath: prep.srt_win, sandboxSid: prep.sandbox_sid, writeRoots: prep.write_roots, denyWrite: prep.deny_write });
        cleanup = () => releaseWindowsSrtWriteRoots({ srtWinPath: prep.srt_win, forgetRoots: [scratchDir] });
      }
      grantedRoots = prep.write_roots;
    }
    const built = buildWindowsSrtExecArgs({
      srtWinPath: prep.srt_win,
      commandArgs: [exe, ...args],
      writeRestricted: true,
      heldByPid: grantedRoots.length ? process.pid : null,
      writeRoots: grantedRoots,
      denyWrite: grantedRoots.length ? [] : prep.deny_write,
      envOverlay,
    });
    return { ...built, cleanup };
  }
  if (prep.backend === 'bwrap') {
    return { ...buildNativeBwrapArgs({ workspaceDir: cwd, scratchDir, networkDeny: prep.network === 'deny', commandArgs: [exe, ...args] }), cleanup: null };
  }
  if (prep.backend === 'wsl-bwrap') {
    return {
      ...buildWslBwrapArgs({
        distro: cfg?.integrations?.wslDistro || 'Ubuntu-24.04',
        user: cfg?.integrations?.wslUser || '',
        workspaceDir: cwd, scratchDir, networkDeny: prep.network === 'deny', commandArgs: [exe, ...args],
      }),
      cleanup: null,
    };
  }
  return { exe, args, cleanup: null };
}

function buildOfficialArgs(protocol, { intent = 'review', sessionId = null } = {}) {
  const implementing = intent === 'implement';
  if (protocol === 'codex') {
    return [
      '-a', 'never', '-s', implementing ? 'workspace-write' : 'read-only',
      ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="elevated"'] : []),
      ...(implementing ? ['-c', 'sandbox_workspace_write.network_access=false'] : []),
      'exec', '--json', '--ignore-user-config',
      ...(implementing ? [] : ['--skip-git-repo-check']),
      ...(sessionId ? ['resume', sessionId] : []),
      '-',
    ];
  }
  if (protocol === 'claude') {
    return [
      '--print', '--verbose', '--output-format', 'stream-json',
      '--permission-mode', implementing ? 'dontAsk' : 'plan',
      '--safe-mode', '--restricted', '--permission-prompts', 'none', '--strict-mcp-config',
      '--tools', implementing ? 'Read,Glob,Grep,Edit,Write' : 'Read,Glob,Grep',
      ...(implementing ? ['--allowedTools', 'Read', 'Glob', 'Grep', 'Edit(./**)', 'Write(./**)'] : []),
      ...(sessionId ? ['--resume', sessionId] : []),
    ];
  }
  if (protocol === 'agy') {
    if (implementing) throw makeError('INTENT_UNSUPPORTED', 'AGY ACP supports read-only review/plan intent only');
    return ['--sandbox', '--mode', 'plan', 'acp', '--include-default-customizations=false'];
  }
  throw makeError('UNSUPPORTED_PROTOCOL', `Unsupported CLI protocol: ${protocol}`);
}

function handleCodexEvent(v, state) {
  if (v.type === 'thread.started' && v.thread_id) state.sessionId = v.thread_id;
  if (v.type === 'item.completed' && v.item?.type === 'agent_message' && v.item.text?.trim()) state.text = v.item.text;
  if (v.type === 'turn.completed') state.completed = true;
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

function handleAgyEvent(v, state, stdin, { cwd, prompt }) {
  if (v.method) {
    if (v.method === 'session/update' && v.params?.update?.sessionUpdate === 'agent_message_chunk' && v.params.update.content?.type === 'text') {
      state.text += v.params.update.content.text;
    }
    if (v.id != null) {
      const reply = v.method === 'session/request_permission'
        ? { jsonrpc: '2.0', id: v.id, result: { outcome: { outcome: 'cancelled' } } }
        : { jsonrpc: '2.0', id: v.id, error: { code: -32601, message: 'Unavailable' } };
      try { stdin.write(`${JSON.stringify(reply)}\n`); } catch { /* ignore */ }
    }
    return;
  }
  if (v.id !== state.acpExpected) return;
  if (v.error || !v.result) {
    state.err = makeCliError(String(v.error?.message || 'ACP request rejected').slice(0, 320), 'ACP_FAILED');
    try { stdin.end(); } catch { /* ignore */ }
    return;
  }
  state.acpExpected += 1;
  if (v.id === 1) {
    const req = state.sessionId
      ? { jsonrpc: '2.0', id: 2, method: 'session/load', params: { cwd, mcpServers: [], sessionId: state.sessionId } }
      : { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } };
    stdin.write(`${JSON.stringify(req)}\n`);
  } else if (v.id === 2) {
    state.sessionId = v.result.sessionId || state.sessionId;
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: state.sessionId, prompt: [{ type: 'text', text: String(prompt || '') }] } })}\n`);
  } else if (v.id === 3) {
    state.completed = v.result.stopReason === 'end_turn';
    stdin.end();
  }
}

export async function runOfficialCliTurn(protocol, {
  cwd, prompt, intent = 'review', sessionId = null, cfg = null, trackKey = null,
  sandboxProfile = null, onSpawn = null, stepMs = 180000, totalMs = 300000, heartbeatMs = 90000,
} = {}) {
  const exe = resolveOfficialCliBin(protocol, cfg);
  if (!exe) throw makeError('CLI_NOT_FOUND', `Official ${protocol} CLI executable not found`);

  const scratch = makeScratchDir(cfg?.appRoot);
  const env = buildIsolatedEnv(protocol, scratch);
  const args = buildOfficialArgs(protocol, { intent, sessionId });
  const unwrapped = unwrapWinNpmShim(exe, args);
  const state = { sessionId: sessionId || null, text: '', completed: false, acpExpected: 1, err: null };
  let finalCmd = null;

  try {
    finalCmd = applyOsSandboxWrapper(unwrapped.exe, unwrapped.args, { sandboxProfile, cwd, scratchDir: scratch, env, cfg });
    const res = await runProcess(finalCmd.exe, finalCmd.args, {
      cwd, env, trackKey, stepMs, totalMs, heartbeatMs,
      stdinText: protocol === 'agy' ? null : String(prompt || ''),
      keepStdinOpen: protocol === 'agy',
      onSpawn: ({ pid, pid_start_time, child, refined }) => {
        onSpawn?.({ pid, pid_start_time });
        // Critical #4: NEVER send duplicate ACP initialize on async refined start_time callback!
        if (!refined && protocol === 'agy') {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'CollabHub', version: '11' } } })}\n`);
        }
      },
      onStdoutLine: (line, stdin) => {
        if (!line.trim()) return;
        const v = safeJsonParse(line, null);
        if (!v) return;
        if (protocol === 'codex') handleCodexEvent(v, state);
        else if (protocol === 'claude') handleClaudeEvent(v, state);
        else if (protocol === 'agy') handleAgyEvent(v, state, stdin, { cwd, prompt });
      },
    });
    if (state.err) throw state.err;
    if (res.code !== 0) throw makeCliError(extractCliErrorTail(res, protocol), 'CLI_EXIT_FAILED');
    if (!state.completed && !state.text.trim()) throw makeError('INCOMPLETE_TURN', `${protocol} exited without completion receipt`);
    return { ok: true, session_id: state.sessionId, text: state.text.trim() };
  } finally {
    finalCmd?.cleanup?.();
    cleanScratchDir(scratch);
  }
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
    finalCmd = applyOsSandboxWrapper(unwrapped.exe, unwrapped.args, { sandboxProfile, cwd, scratchDir: scratch, env, cfg });
    const res = await runner(finalCmd.exe, finalCmd.args, { cwd, env, stdinText: String(prompt || ''), trackKey, onSpawn, stepMs, totalMs });
    if (res.code !== 0) throw makeCliError(extractCliErrorTail(res, 'gemini'), 'CLI_EXIT_FAILED');
    const parsed = safeJsonParse(String(res.stdout || '').trim(), null);
    const text = String(parsed?.response ?? parsed?.text ?? parsed?.result ?? res.stdout ?? '').trim();
    return { ok: true, session_id: parsed?.session_id || sessionId || null, text: text.slice(0, 32000) };
  } finally {
    finalCmd?.cleanup?.();
    cleanScratchDir(scratch);
  }
}

export async function probeOfficialCli(protocol, cfg = null) {
  const exe = protocol === 'gemini' ? findOnPath(['gemini'], process.env) : resolveOfficialCliBin(protocol, cfg);
  if (!exe) return { status: 'offline', available: false, detail: `${protocol} not found` };
  const w = unwrapWinNpmShim(exe, ['--version']);
  try {
    const res = await runProcess(w.exe, w.args, { scheduleToStartMs: 6000, heartbeatMs: 12000, stepMs: 12000, totalMs: 12000 });
    const version = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0].slice(0, 120);
    return res.code === 0
      ? { status: 'online', available: true, path: exe, detail: version || `${protocol} ready` }
      : { status: 'offline', available: false, path: exe, detail: extractCliErrorTail(res, protocol) };
  } catch (err) {
    return { status: 'offline', available: false, path: exe, detail: err.message };
  }
}
