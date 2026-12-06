import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { INTEGRATIONS, INTEGRATIONS_PATH, toWslPath } from './config.mjs';
import { makeError } from './kernel/util.mjs';
import { killProcessTree } from './process-tree.mjs';
import { privateTurnDirectory, turnTemporaryEnvironment } from './turn-directory.mjs';

const BUILTINS = { codex: { protocol: 'codex', command: 'codex' }, claude: { protocol: 'claude', command: 'claude' }, agy: { protocol: 'acp', command: 'agy' } };
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,191}$/;
const EPHEMERAL_FLAGS = { codex: '--ephemeral', claude: '--no-session-persistence' };
const HOST_ENV_KEYS = 'PATH HOME USER LOGNAME USERPROFILE USERNAME USERDOMAIN HOMEDRIVE HOMEPATH SystemRoot windir SystemDrive COMSPEC PATHEXT ProgramFiles ProgramFiles(x86) ProgramW6432 ProgramData APPDATA LOCALAPPDATA TEMP TMP TMPDIR LANG LC_ALL LC_CTYPE TZ XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME XDG_RUNTIME_DIR HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS'.split(' ');
const ACCOUNT_ENV = { codex: ['CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'], claude: ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'] };
const CLOUD_ROUTES = {
  CLAUDE_CODE_USE_BEDROCK: 'AWS_PROFILE AWS_REGION AWS_DEFAULT_REGION AWS_CONFIG_FILE AWS_SHARED_CREDENTIALS_FILE AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN ANTHROPIC_BEDROCK_BASE_URL ANTHROPIC_BEDROCK_MANTLE_BASE_URL ANTHROPIC_BEDROCK_REGION_PREFIX ANTHROPIC_BEDROCK_SERVICE_TIER'.split(' '),
  CLAUDE_CODE_USE_VERTEX: 'CLOUD_ML_REGION GOOGLE_CLOUD_PROJECT GOOGLE_APPLICATION_CREDENTIALS ANTHROPIC_VERTEX_PROJECT_ID ANTHROPIC_VERTEX_BASE_URL'.split(' '),
};
const WINDOWS_SANDBOX_HELP = 'The elevated native Codex sandbox must be provisioned for this Windows account. Open Codex on Windows and complete its sandbox setup, or ask your administrator.';
const MISSING_WINDOWS_SANDBOX_RE = /(?:windows sandbox|elevated sandbox)[^\r\n]{0,140}(?:not (?:installed|configured|provisioned)|setup (?:failed|required)|requires? (?:setup|provisioning))|sandbox setup (?:failed|required)|(?:CreateProcessAsUserW|LogonUserW)[^\r\n]{0,90}\b(?:1314|1385)\b/i;

export const isSessionId = (id) => typeof id === 'string' && SESSION_ID_RE.test(id);
const windowsCodex = (config, runtime) => process.platform === 'win32' && runtime === 'native' && config.protocol === 'codex';
const usesAgy = (config, runtime) => config.protocol === 'acp'
  && (config.command === 'agy' || /^agy(?:\.exe)?$/i.test(path.win32.basename((runtime === 'wsl' ? config.wsl_path : config.native_path) || config.command)));

export function cliRegistry(file = INTEGRATIONS_PATH) {
  let overlay = {};
  try { overlay = JSON.parse(fs.readFileSync(file, 'utf8')).cliSessionProviders ?? {}; } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const entries = new Map(Object.entries(BUILTINS));
  for (const [id, config] of Object.entries(overlay)) {
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(id) || !config || typeof config !== 'object') throw makeError('INVALID_CLI_REGISTRY', 'Invalid CLI provider');
    const provider = { ...entries.get(id), ...config };
    if (!['codex', 'claude', 'acp'].includes(provider.protocol) || !/^[a-zA-Z0-9_.-]+$/.test(provider.command)) throw makeError('INVALID_CLI_REGISTRY', 'Invalid CLI protocol or command');
    if (provider.timeout_s !== undefined && (!Number.isInteger(provider.timeout_s) || provider.timeout_s < 1 || provider.timeout_s > 3600)) throw makeError('INVALID_CLI_REGISTRY', 'CLI timeout_s must be between 1 and 3600 seconds');
    entries.set(id, provider);
  }
  return entries;
}

export function nativeExecutable(config) {
  if (config.native_path) {
    if (!path.isAbsolute(config.native_path) || (process.platform === 'win32' && !/\.exe$/i.test(config.native_path))) throw makeError('INVALID_CLI_REGISTRY', 'Expected an absolute native executable');
    return config.native_path;
  }
  const win = process.platform === 'win32';
  const dirs = (process.env.PATH ?? '').split(path.delimiter).map((s) => s.replace(/^"(.*)"$/, '$1')).filter((s) => path.isAbsolute(s));
  const candidates = [];
  if (win && config.command === 'agy' && process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'agy/bin/agy.exe'));
  if (win && config.command === 'codex' && process.env.APPDATA) {
    const target = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
    if (target) candidates.push(path.join(process.env.APPDATA, `npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-${process.arch}/vendor/${target}-pc-windows-msvc/bin/codex.exe`));
  }
  for (const dir of dirs) candidates.push(path.join(dir, config.command + (win ? '.exe' : '')));
  if (win && config.command === 'claude') for (const dir of dirs) candidates.push(path.join(dir, 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'));
  const found = candidates.find((f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } });
  if (!found) throw makeError('CLI_NOT_FOUND', `Native executable unavailable: ${config.command}`);
  return found;
}

export function childEnvironment(protocol, profile) {
  const keys = [...HOST_ENV_KEYS, ...(profile ? [] : ACCOUNT_ENV[protocol] ?? [])];
  if (protocol === 'claude') {
    keys.push('CLAUDE_CODE_GIT_BASH_PATH');
    if (!profile) for (const [sel, settings] of Object.entries(CLOUD_ROUTES)) if (/^(?:1|true)$/i.test(process.env[sel] ?? '')) keys.push(sel, ...settings);
  }
  const env = {};
  for (const key of keys) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

export function profileEnvironment(config, runtime) {
  if (config.profile_dir === undefined) return null;
  if (runtime !== 'native' || !['claude', 'codex'].includes(config.protocol)) throw makeError('CLI_PROFILE_UNSUPPORTED', 'profile_dir supports native Codex and Claude account directories only');
  const profile = config.profile_dir;
  if (typeof profile !== 'string' || !path.isAbsolute(profile)) throw makeError('INVALID_CLI_PROFILE', 'Expected an existing absolute profile directory');
  try {
    const directory = fs.realpathSync.native(profile);
    if (path.relative(profile, directory) || !fs.statSync(directory).isDirectory()) throw new Error('Not a canonical directory');
    return { [config.protocol === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']: directory };
  } catch { throw makeError('INVALID_CLI_PROFILE', 'Configured CLI profile directory is unavailable'); }
}

export function cliIsolationTier(config, runtime, intent = 'review') {
  if (config.protocol === 'codex') return `codex-${runtime}-${intent === 'implement' ? 'workspace-write' : 'read-only'}`;
  if (config.protocol === 'claude') return 'claude-restricted-file-tools';
  return usesAgy(config, runtime) ? 'agy-plan-terminal-sandbox' : 'acp-client-permissions';
}

function launchSpec(config, runtime, dir) {
  if (runtime === 'native') return { exe: nativeExecutable(config), prefix: [], cwd: dir?.path };
  if (runtime !== 'wsl' || process.platform !== 'win32') throw makeError('RUNTIME_UNAVAILABLE', 'WSL requires a Windows host');
  if (!process.env.SystemRoot) throw makeError('RUNTIME_UNAVAILABLE', 'Windows system directory is unavailable');
  const { wslDistro: distro, wslUser: user } = INTEGRATIONS;
  if (!distro || !user || user === 'root') throw makeError('RUNTIME_UNAVAILABLE', 'Configure the WSL distribution and ordinary user');
  const command = config.wsl_path || `/home/${user}/.local/bin/${config.command}`;
  const prefix = config.wsl_path_prefix ?? [];
  if (!Array.isArray(prefix) || prefix.some((d) => typeof d !== 'string' || !path.posix.isAbsolute(d) || /[:\0\r\n]/.test(d))) throw makeError('INVALID_CLI_REGISTRY', 'Expected absolute directories in wsl_path_prefix');
  if (!path.posix.isAbsolute(command)) throw makeError('INVALID_CLI_REGISTRY', 'Expected absolute wsl_path');
  return {
    exe: path.join(process.env.SystemRoot, 'System32', 'wsl.exe'), cwd: dir?.path, wslCommand: command,
    prefix: ['-d', distro, '-u', user, ...(dir ? ['--cd', dir.wsl] : []), '--exec', '/usr/bin/env', '-i', `HOME=/home/${user}`, `USER=${user}`, `LOGNAME=${user}`, 'LANG=C.UTF-8', `PATH=${[...prefix, `/home/${user}/.local/bin`, '/usr/local/bin', '/usr/bin', '/bin'].join(':')}`],
  };
}

function interact(spec, args, { timeout, begin, event, result, onSpawn, raw = false, inspectExit, cap = 8 * 1024 * 1024 }) {
  return new Promise((resolve, reject) => {
    const containment = spec.wslCommand ? ['/usr/bin/timeout', '--kill-after=2s', `${Math.ceil(timeout / 1000)}s`, spec.wslCommand] : [];
    let scratch;
    try { scratch = spec.scratchParent && privateTurnDirectory(spec.scratchParent, { recoverable: true, writableRoot: spec.cwd ?? spec.scratchParent, hostManaged: spec.reviewScratch }); } catch { throw makeError('CLI_SCRATCH_UNAVAILABLE', 'Cannot create the private turn directory'); }
    const localTmp = scratch && turnTemporaryEnvironment(scratch.directory);
    const guestTmp = scratch && spec.wslCommand ? Object.keys(localTmp).map((k) => `${k}=${toWslPath(scratch.directory)}`) : [];
    let child;
    try {
      child = spawn(spec.exe, [...spec.prefix, ...guestTmp, ...containment, ...args], {
        cwd: spec.cwd, env: { ...childEnvironment(spec.wslCommand ? null : spec.protocol, spec.profile), ...spec.profile, ...localTmp },
        stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true, detached: process.platform !== 'win32',
      });
    } catch { scratch?.removeTemp(); throw makeError('CLI_SPAWN_FAILED', 'Unable to start provider CLI'); }

    const st = { uncertainIO: false, buffer: '', diagnostic: '', bytes: 0, error: null, settled: false, sandboxFailed: false, tail: '', diagBytes: 0 };
    if (scratch) child.once('close', () => scratch.removeTemp({ uncertain: st.uncertainIO }));
    const [decoder, diagDecoder] = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    const finish = (err, value) => {
      if (st.settled) return;
      st.settled = true; clearTimeout(timer);
      if (err && st.sandboxFailed && ['CLI_EXIT_FAILED', 'PROVIDER_TURN_FAILED'].includes(err.code)) reject(makeError('CLI_WINDOWS_SANDBOX_SETUP_REQUIRED', WINDOWS_SANDBOX_HELP));
      else if (err) reject(err);
      else resolve(value);
    };
    const stop = (err) => {
      if (st.error) return;
      st.uncertainIO = true; st.error = err;
      killProcessTree(child);
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      finish(err);
    };
    const line = (text) => {
      if (!text.trim()) return;
      let json;
      try { json = JSON.parse(text); } catch { throw makeError('INVALID_CLI_OUTPUT', 'CLI emitted invalid JSON'); }
      event(json, child.stdin);
    };
    const timer = setTimeout(() => stop(makeError('CLI_TIMEOUT', 'CLI deadline exceeded; query the original request before retrying')), timeout);
    child.stdin.on('error', (err) => { if (err.code !== 'EPIPE') stop(err); });
    child.stderr.on('data', (part) => {
      if (raw && st.diagBytes < cap) {
        const slice = part.subarray(0, cap - st.diagBytes);
        st.diagnostic += diagDecoder.write(slice); st.diagBytes += slice.length;
      } else if (spec.windowsCodex && !st.sandboxFailed) {
        const l = st.tail + part.toString('utf8');
        st.sandboxFailed = MISSING_WINDOWS_SANDBOX_RE.test(l); st.tail = l.slice(-220);
      }
    });
    child.stdout.on('data', (part) => {
      if ((st.bytes += part.length) > cap) { stop(makeError('CLI_OUTPUT_LIMIT', 'CLI output exceeded its limit')); return; }
      st.buffer += decoder.write(part);
      if (raw) return;
      try { for (let pos; (pos = st.buffer.indexOf('\n')) >= 0;) { line(st.buffer.slice(0, pos)); st.buffer = st.buffer.slice(pos + 1); } } catch (err) { stop(err); }
    });
    child.on('error', (err) => finish(makeError(err.code === 'ENOENT' ? 'CLI_NOT_FOUND' : 'CLI_SPAWN_FAILED', 'Unable to start provider CLI')));
    child.on('close', (code) => {
      if (st.settled) return;
      try {
        st.buffer += decoder.end();
        if (inspectExit) return finish(null, inspectExit(code, st.buffer, st.diagnostic + diagDecoder.end()));
        if (!raw) line(st.buffer);
        if (code !== 0) throw makeError('CLI_EXIT_FAILED', `Provider exited with code ${code ?? 'unknown'}`);
        finish(null, raw ? (st.buffer.trim() ? st.buffer : st.diagnostic + diagDecoder.end()) : result());
      } catch (err) { finish(err); }
    });
    child.on('spawn', () => { try { scratch?.registerChild(child.pid); onSpawn?.({ pid: child.pid }); begin(child.stdin); } catch (err) { stop(err); } });
  });
}

async function probeLogin(config, spec) {
  const command = config.protocol;
  if (!['codex', 'claude'].includes(command) || config.command !== command) return { authentication: 'unsupported', authentication_reason: 'NO_OFFICIAL_LOGIN_STATUS' };
  try {
    return await interact(spec, command === 'codex' ? ['login', 'status'] : ['auth', 'status', '--json'], {
      timeout: 6000, raw: true, cap: 32 * 1024, begin: (s) => s.end(),
      inspectExit(code, stdout, stderr) {
        if (command === 'claude') {
          try {
            const st = JSON.parse(stdout);
            if (code === 0 && st.loggedIn === true) return { authentication: 'logged_in' };
            if ((code === 0 || code === 1) && st.loggedIn === false) return { authentication: 'logged_out' };
          } catch { /* unrecognized output is not a sign-out receipt */ }
        } else {
          const st = `${stdout}\n${stderr}`;
          if (code === 0 && /^Logged in\b/im.test(st)) return { authentication: 'logged_in' };
          if (code === 1 && /^Not logged in\s*$/im.test(st)) return { authentication: 'logged_out' };
        }
        return { authentication: 'unknown', authentication_reason: 'UNRECOGNIZED_LOGIN_STATUS' };
      },
    });
  } catch (err) { return { authentication: 'unknown', authentication_reason: err.code || 'LOGIN_CHECK_FAILED' }; }
}

export async function probeCliProvider(provider, config, runtime, options = {}) {
  const resolveLaunch = typeof options === 'function' ? options : options.resolveLaunch ?? launchSpec;
  const checkLogin = options.checkLogin === true;
  try {
    const spec = { ...resolveLaunch(config, runtime), protocol: config.protocol, profile: profileEnvironment(config, runtime) };
    const probe = (args) => interact(spec, args, { timeout: 6000, begin: (s) => s.end(), raw: true, cap: 256 * 1024 });
    const subcommand = config.protocol === 'codex' ? 'exec' : usesAgy(config, runtime) ? 'acp' : null;
    const [version, help, topHelp] = await Promise.all([probe(['--version']), probe(subcommand ? [subcommand, '--help'] : ['--help']), usesAgy(config, runtime) ? probe(['--help']) : null]);
    const flags = config.protocol === 'codex' ? ['--json', '--ignore-user-config', '--skip-git-repo-check']
      : config.protocol === 'claude' ? ['--output-format', '--safe-mode', '--restricted', '--permission-prompts']
      : usesAgy(config, runtime) ? ['--include-default-customizations'] : ['acp'];
    const supported = flags.every((f) => help.includes(f)) && (topHelp === null || (/^\s*(?:-\w,\s*)?--mode\b/m.test(topHelp) && /^\s*--sandbox\b/m.test(topHelp) && /^\s*acp\s+\S/m.test(topHelp)));
    return {
      provider, runtime, protocol: config.protocol, available: supported, version: version.trim().slice(0, 180),
      ephemeral_review: supported && Boolean(EPHEMERAL_FLAGS[config.protocol] && help.includes(EPHEMERAL_FLAGS[config.protocol])),
      intents: supported ? (config.protocol === 'acp' ? ['review'] : ['review', 'implement']) : [],
      isolation_tier: cliIsolationTier(config, runtime),
      ...(windowsCodex(config, runtime) ? { runtime_requirement: WINDOWS_SANDBOX_HELP } : {}),
      ...(!supported ? { error_code: 'CLI_FLAGS_UNSUPPORTED' } : {}),
      ...(checkLogin ? await probeLogin(config, spec) : { authentication: 'not_checked' }),
    };
  } catch (err) {
    return { provider, runtime, protocol: config.protocol, available: false, intents: [], ephemeral_review: false, error_code: err.code || 'PROBE_FAILED', ...(checkLogin ? { authentication: 'unknown', authentication_reason: err.code || 'PROBE_FAILED' } : { authentication: 'not_checked' }) };
  }
}

export async function runProviderTurn(config, {
  runtime, dir, sessionId, prompt, onId, onSpawn, intent = 'review', role, ephemeral = false,
  timeout = (config.timeout_s ?? (ephemeral || role === 'reviewer' ? 300 : 120)) * 1000,
}, resolveLaunch = launchSpec) {
  if (ephemeral && (intent !== 'review' || sessionId != null)) throw makeError('INVALID_EPHEMERAL_SESSION', 'One-shot review requires a fresh session');
  if (ephemeral && !EPHEMERAL_FLAGS[config.protocol]) throw makeError('EPHEMERAL_UNSUPPORTED', 'Provider has no supported no-history mode');
  const persistenceArgs = ephemeral ? [EPHEMERAL_FLAGS[config.protocol]] : [];
  const spec = { ...resolveLaunch(config, runtime, dir), protocol: config.protocol, profile: profileEnvironment(config, runtime), windowsCodex: windowsCodex(config, runtime), scratchParent: dir.path, reviewScratch: intent === 'review' };
  let id = null;
  let text = '';
  let completed = false;
  const remember = (val) => {
    if (!isSessionId(val) || (sessionId && sessionId !== val) || (id && val !== id)) throw makeError('SESSION_ID_MISMATCH', 'Provider returned an unexpected session identity');
    if (!id) { id = val; onId(id); }
  };
  const result = () => { if (!id || !completed) throw makeError('INCOMPLETE_CLI_TURN', 'Missing provider session or turn-completion receipt'); return { session_id: id, text }; };

  if (config.protocol === 'acp') {
    const cwd = runtime === 'wsl' ? dir.wsl : dir.path;
    const req = (s, rid, method, params) => s.write(`${JSON.stringify({ jsonrpc: '2.0', id: rid, method, params })}\n`);
    const args = usesAgy(config, runtime) ? ['--sandbox', '--mode', 'plan', 'acp', '--include-default-customizations=false'] : ['acp'];
    let expected = 1;
    return interact(spec, args, {
      timeout, result, onSpawn,
      begin: (s) => req(s, 1, 'initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'CollabHub', version: '1' } }),
      event(v, s) {
        if (v.method) {
          if (v.method === 'session/update' && v.params?.sessionId === id && v.params?.update?.sessionUpdate === 'agent_message_chunk' && v.params.update.content?.type === 'text') text += v.params.update.content.text;
          if (v.id != null) s.write(`${JSON.stringify({ jsonrpc: '2.0', id: v.id, ...(v.method === 'session/request_permission' ? { result: { outcome: { outcome: 'cancelled' } } } : { error: { code: -32601, message: 'Client operation unavailable' } }) })}\n`);
          return;
        }
        if (v.id !== expected) return;
        if (v.error || !v.result) throw makeError('ACP_REQUEST_FAILED', `Provider rejected ACP request ${expected}`);
        expected += 1;
        if (v.id === 1) {
          if (v.result.protocolVersion !== 1 || (sessionId && !v.result.agentCapabilities?.loadSession)) throw makeError('ACP_UNSUPPORTED', 'Required ACP capability unavailable');
          req(s, 2, sessionId ? 'session/load' : 'session/new', { cwd, mcpServers: [], ...(sessionId ? { sessionId } : {}) });
        } else if (v.id === 2) { remember(v.result.sessionId ?? sessionId); req(s, 3, 'session/prompt', { sessionId: id, prompt: [{ type: 'text', text: prompt }] }); }
        else if (v.id === 3) { if (v.result.stopReason !== 'end_turn') throw makeError('ACP_TURN_STOPPED', 'Provider stopped before end_turn'); completed = true; s.end(); }
      },
    });
  }

  const codex = config.protocol === 'codex';
  const implementing = intent === 'implement';
  const args = codex
    ? ['-a', 'never', '-s', implementing ? 'workspace-write' : 'read-only', ...(runtime === 'native' && process.platform === 'win32' ? ['-c', 'windows.sandbox="elevated"'] : []),
      ...(implementing ? ['-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'sandbox_workspace_write.network_access=false', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true'] : []),
      'exec', '--json', '--ignore-user-config', ...(implementing ? [] : ['--skip-git-repo-check']), ...persistenceArgs, ...(sessionId ? ['resume', sessionId] : []), '-']
    : ['--print', '--verbose', '--output-format', 'stream-json', ...persistenceArgs, '--permission-mode', implementing ? 'dontAsk' : 'plan',
      '--safe-mode', '--restricted', '--permission-prompts', 'none', '--strict-mcp-config', '--tools', implementing ? 'Read,Glob,Grep,Edit,Write' : 'Read,Glob,Grep',
      ...(implementing ? ['--allowedTools', 'Read', 'Glob', 'Grep', 'Edit(./**)', 'Write(./**)'] : []), ...(sessionId ? ['--resume', sessionId] : [])];
  return interact(spec, args, {
    timeout, result, onSpawn, begin: (s) => s.end(prompt),
    event(v) {
      if (codex) {
        if (v.type === 'thread.started') remember(v.thread_id);
        if (v.type === 'item.completed' && v.item?.type === 'agent_message' && v.item.text?.trim()) text = v.item.text;
        if (v.type === 'turn.completed') completed = true;
        if (v.type === 'turn.failed') {
          if (spec.windowsCodex && MISSING_WINDOWS_SANDBOX_RE.test(v.error?.message ?? '')) throw makeError('CLI_WINDOWS_SANDBOX_SETUP_REQUIRED', WINDOWS_SANDBOX_HELP);
          throw makeError('PROVIDER_TURN_FAILED', 'Codex turn failed');
        }
      } else {
        if (v.type === 'system' && v.subtype === 'init') remember(v.session_id);
        if (v.type === 'assistant' && Array.isArray(v.message?.content)) { const r = v.message.content.filter((p) => p.type === 'text').map((p) => p.text).join(''); if (r.trim()) text = r; }
        if (v.type === 'result') { remember(v.session_id); if (v.is_error || v.subtype !== 'success') throw makeError('PROVIDER_TURN_FAILED', 'Claude turn failed'); if (v.result?.trim()) text = v.result; completed = true; }
      }
    },
  });
}
