import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findOnPath, makeError } from './config.mjs';
import { runProcess } from './proc.mjs';

export const RATE_LIMIT_RE = /\b429\b|rate.?limit|usage\s+limit|too many requests|quota\s*(?:exceeded|exhausted|limit)|overloaded_error|resource.?exhausted|purchase\s+more\s+credits|try\s+again\s+at/i;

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
  agy: [],
};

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

function buildCleanEnv(protocol, scratchDir, env = process.env) {
  const out = {};
  for (const k of [...HOST_ENV_KEYS, ...(ACCOUNT_ENV[protocol] || [])]) {
    if (env[k] !== undefined) out[k] = env[k];
  }
  out.TEMP = scratchDir;
  out.TMP = scratchDir;
  out.TMPDIR = scratchDir;
  return out;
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

function buildArgs(protocol, { intent = 'review', sessionId = null } = {}) {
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

/**
 * Execute one real turn against official local Codex / Claude / AGY CLI (zero OAuth proxying).
 */
export async function runOfficialCliTurn(protocol, {
  cwd, prompt, intent = 'review', sessionId = null, cfg = null, trackKey = null,
  onSpawn = null, stepMs = 180000, totalMs = 300000, heartbeatMs = 90000,
} = {}) {
  const exe = resolveOfficialCliBin(protocol, cfg);
  if (!exe) throw makeError('CLI_NOT_FOUND', `Official ${protocol} CLI executable not found`);

  const scratch = makeScratchDir(cfg?.appRoot);
  const env = buildCleanEnv(protocol, scratch);
  const args = buildArgs(protocol, { intent, sessionId });

  let resolvedSession = sessionId || null;
  let text = '';
  let completed = false;
  let acpExpected = 1;
  let turnErr = null;

  const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(exe);
  const spawnExe = isWinCmd ? (process.env.ComSpec || 'cmd.exe') : exe;
  const spawnArgs = isWinCmd ? ['/d', '/s', '/c', exe, ...args] : args;

  try {
    const res = await runProcess(spawnExe, spawnArgs, {
      cwd, env, trackKey, stepMs, totalMs, heartbeatMs,
      stdinText: protocol === 'agy' ? null : String(prompt || ''),
      keepStdinOpen: protocol === 'agy',
      onSpawn: ({ pid, pid_start_time, child }) => {
        onSpawn?.({ pid, pid_start_time });
        if (protocol === 'agy') {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'CollabHub', version: '10' } } })}\n`);
        }
      },
      onStdoutLine: (line, stdin) => {
        if (!line.trim()) return;
        let v;
        try { v = JSON.parse(line); } catch { return; }

        if (protocol === 'codex') {
          if (v.type === 'thread.started' && v.thread_id) resolvedSession = v.thread_id;
          if (v.type === 'item.completed' && v.item?.type === 'agent_message' && v.item.text?.trim()) text = v.item.text;
          if (v.type === 'turn.completed') completed = true;
          if (v.type === 'turn.failed') {
            const detail = String(v.error?.message || v.message || 'Codex turn failed').slice(0, 240);
            const is429 = RATE_LIMIT_RE.test(detail);
            turnErr = makeError(is429 ? 'RATE_LIMITED' : 'PROVIDER_TURN_FAILED', detail, { is429 });
          }
          return;
        }

        if (protocol === 'claude') {
          if (v.type === 'system' && v.subtype === 'init' && v.session_id) resolvedSession = v.session_id;
          if (v.type === 'assistant' && Array.isArray(v.message?.content)) {
            const chunk = v.message.content.filter((p) => p.type === 'text').map((p) => p.text).join('');
            if (chunk.trim()) text = chunk;
          }
          if (v.type === 'result') {
            if (v.session_id) resolvedSession = v.session_id;
            if (v.is_error || v.subtype !== 'success') {
              const raw = Array.isArray(v.errors) && v.errors.length ? v.errors.join('; ') : (v.result || v.error || v.subtype || 'Claude turn failed');
              const detail = String(raw).replace(/[\r\n]+/g, ' ').slice(0, 240);
              const is429 = RATE_LIMIT_RE.test(detail);
              turnErr = makeError(is429 ? 'RATE_LIMITED' : 'PROVIDER_TURN_FAILED', detail, { is429 });
            } else {
              if (v.result?.trim()) text = v.result;
              completed = true;
            }
          }
          return;
        }

        if (protocol === 'agy') {
          if (v.method) {
            if (v.method === 'session/update' && v.params?.update?.sessionUpdate === 'agent_message_chunk' && v.params.update.content?.type === 'text') {
              text += v.params.update.content.text;
            }
            if (v.id != null) {
              const reply = v.method === 'session/request_permission'
                ? { jsonrpc: '2.0', id: v.id, result: { outcome: { outcome: 'cancelled' } } }
                : { jsonrpc: '2.0', id: v.id, error: { code: -32601, message: 'Unavailable' } };
              try { stdin.write(`${JSON.stringify(reply)}\n`); } catch { /* ignore */ }
            }
            return;
          }
          if (v.id !== acpExpected) return;
          if (v.error || !v.result) {
            const detail = String(v.error?.message || 'ACP request rejected').slice(0, 240);
            const is429 = RATE_LIMIT_RE.test(detail);
            turnErr = makeError(is429 ? 'RATE_LIMITED' : 'ACP_FAILED', detail, { is429 });
            try { stdin.end(); } catch { /* ignore */ }
            return;
          }
          acpExpected += 1;
          if (v.id === 1) {
            const req = sessionId
              ? { jsonrpc: '2.0', id: 2, method: 'session/load', params: { cwd, mcpServers: [], sessionId } }
              : { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } };
            stdin.write(`${JSON.stringify(req)}\n`);
          } else if (v.id === 2) {
            resolvedSession = v.result.sessionId || sessionId;
            stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: resolvedSession, prompt: [{ type: 'text', text: String(prompt || '') }] } })}\n`);
          } else if (v.id === 3) {
            completed = v.result.stopReason === 'end_turn';
            stdin.end();
          }
        }
      },
    });

    if (turnErr) throw turnErr;
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout || `CLI exit ${res.code}`).trim().slice(0, 240);
      const is429 = RATE_LIMIT_RE.test(detail);
      throw makeError(is429 ? 'RATE_LIMITED' : 'CLI_EXIT_FAILED', detail, { is429 });
    }
    if (!completed && !text.trim()) {
      throw makeError('INCOMPLETE_TURN', `${protocol} exited without completion receipt`);
    }
    return { ok: true, session_id: resolvedSession, text: text.trim() };
  } finally {
    cleanScratchDir(scratch);
  }
}

export async function probeOfficialCli(protocol, cfg = null) {
  const exe = resolveOfficialCliBin(protocol, cfg);
  if (!exe) return { available: false, error: `${protocol} not found` };
  const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(exe);
  try {
    const res = await runProcess(isWinCmd ? (process.env.ComSpec || 'cmd.exe') : exe, isWinCmd ? ['/d', '/s', '/c', exe, '--version'] : ['--version'], {
      scheduleToStartMs: 4000, heartbeatMs: 6000, stepMs: 6000, totalMs: 6000,
    });
    const version = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0].slice(0, 120);
    return { available: res.code === 0, path: exe, version };
  } catch (err) {
    return { available: false, path: exe, error: err.message };
  }
}
