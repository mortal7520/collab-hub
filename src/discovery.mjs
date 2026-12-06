import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { INTEGRATIONS } from './config.mjs';
import { nowIso } from './kernel/util.mjs';
import { listAgents } from './registry.mjs';

const execFileAsync = promisify(execFile);

const KNOWN_LOCAL_ENDPOINTS = [
  ['ollama', 'Ollama (本地)', 'http://127.0.0.1:11434/v1'],
  ['lmstudio', 'LM Studio (本地)', 'http://127.0.0.1:1234/v1'],
  ['vllm', 'vLLM / LocalAI (本地)', 'http://127.0.0.1:8000/v1'],
].map(([id_prefix, label, base_url]) => ({ id_prefix, label, base_url, models_url: `${base_url}/models` }));

const cliSpec = (id, name, bin, roles, args, timeout_s = 180) => ({
  id, name, binaries: [`${bin}.exe`, bin], roles,
  config_template: (cmd) => ({ command: cmd, args, prompt_mode: 'arg', timeout_s }),
});

const KNOWN_CLI_CANDIDATES = [
  cliSpec('claude-cli', 'Claude Code CLI', 'claude', ['planner', 'researcher', 'implementer', 'reviewer', 'synthesizer'], ['-p', '{{prompt}}'], 240),
  cliSpec('codex-cli', 'Codex CLI', 'codex', ['planner', 'researcher', 'implementer', 'tester', 'reviewer'], ['exec', '--skip-git-repo-check', '{{prompt}}'], 240),
  cliSpec('agy-cli', 'Antigravity CLI', 'agy', ['planner', 'researcher', 'implementer', 'reviewer'], ['-p', '{{prompt}}']),
  cliSpec('cursor-agent-cli', 'Cursor Agent CLI', 'cursor-agent', ['implementer', 'reviewer', 'researcher'], ['-p', '{{prompt}}']),
  cliSpec('gemini-cli', 'Gemini CLI', 'gemini', ['researcher', 'reviewer', 'synthesizer'], ['-p', '{{prompt}}'], 120),
  cliSpec('aider-cli', 'Aider CLI', 'aider', ['implementer', 'reviewer'], ['--yes', '--message', '{{prompt}}']),
  cliSpec('opencode-cli', 'OpenCode CLI', 'opencode', ['implementer', 'researcher', 'reviewer'], ['run', '{{prompt}}']),
  cliSpec('qwen-cli', 'Qwen Code CLI', 'qwen', ['researcher', 'implementer', 'reviewer'], ['-p', '{{prompt}}'], 120),
];

const KNOWN_CLOUD_ENV_PROVIDERS = [
  { id: 'deepseek-r1', name: 'DeepSeek Reasoner', env_var: 'DEEPSEEK_API_KEY', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner', roles: ['planner', 'reviewer', 'synthesizer'] },
  { id: 'openrouter-auto', name: 'OpenRouter', env_var: 'OPENROUTER_API_KEY', base_url: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4', roles: ['researcher', 'reviewer', 'synthesizer'] },
  { id: 'openai-api', name: 'OpenAI API', env_var: 'OPENAI_API_KEY', base_url: 'https://api.openai.com/v1', model: 'gpt-4.1', roles: ['planner', 'reviewer', 'synthesizer'] },
  { id: 'siliconflow-api', name: 'SiliconFlow', env_var: 'SILICONFLOW_API_KEY', base_url: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-Coder-32B-Instruct', roles: ['researcher', 'reviewer'] },
];

const dirArg = (dir) => [dir];
const emptyArg = () => [];

function getDesktopAppCandidates(envObj = process.env) {
  const localApp = envObj.LOCALAPPDATA || '';
  const progFiles = envObj.ProgramFiles || '';
  const home = os.homedir();
  const app = (id, name, paths, launch_args = dirArg) => ({ id, name, paths, launch_args });
  if (process.platform === 'win32') {
    return [
      app('antigravity', 'Antigravity Desktop', [path.join(localApp, 'Programs', 'Antigravity', 'Antigravity.exe')]),
      app('claude-desktop', 'Claude Desktop', [path.join(localApp, 'AnthropicClaude', 'claude.exe'), path.join(localApp, 'Programs', 'Claude', 'Claude.exe')], emptyArg),
      app('codex-desktop', 'Codex Desktop', [path.join(localApp, 'Programs', 'Codex', 'Codex.exe'), path.join(localApp, 'Codex', 'Codex.exe')]),
      app('cursor', 'Cursor IDE', [path.join(localApp, 'Programs', 'cursor', 'Cursor.exe')]),
      app('windsurf', 'Windsurf IDE', [path.join(localApp, 'Programs', 'Windsurf', 'Windsurf.exe')]),
      app('vscode', 'VS Code', [path.join(localApp, 'Programs', 'Microsoft VS Code', 'Code.exe'), path.join(progFiles, 'Microsoft VS Code', 'Code.exe')]),
      app('zed', 'Zed Editor', [path.join(localApp, 'Programs', 'Zed', 'Zed.exe')]),
      app('kiro', 'Kiro IDE', [path.join(localApp, 'Programs', 'Kiro', 'Kiro.exe')]),
      app('windows-terminal', 'Windows Terminal', [path.join(localApp, 'Microsoft', 'WindowsApps', 'wt.exe')], (dir) => ['-d', dir]),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      app('antigravity', 'Antigravity Desktop', ['/Applications/Antigravity.app']),
      app('claude-desktop', 'Claude Desktop', ['/Applications/Claude.app'], emptyArg),
      app('codex-desktop', 'Codex Desktop', ['/Applications/Codex.app']),
      app('cursor', 'Cursor IDE', ['/Applications/Cursor.app']),
      app('windsurf', 'Windsurf IDE', ['/Applications/Windsurf.app']),
      app('zed', 'Zed Editor', ['/Applications/Zed.app']),
      app('kiro', 'Kiro IDE', ['/Applications/Kiro.app']),
      app('vscode', 'VS Code', ['/Applications/Visual Studio Code.app']),
    ];
  }
  return [
    app('antigravity', 'Antigravity CLI', [path.join(home, '.local', 'bin', 'agy')]),
    app('codex-cli', 'Codex CLI', [path.join(home, '.local', 'bin', 'codex')]),
    app('claude-cli', 'Claude Code CLI', [path.join(home, '.local', 'bin', 'claude')], (dir) => ['--add-dir', dir]),
    app('zed', 'Zed Editor', ['/usr/bin/zed', path.join(home, '.local', 'bin', 'zed')]),
    app('vscode', 'VS Code', ['/usr/bin/code', '/usr/local/bin/code']),
  ];
}

async function discoverWslClis(registeredIds) {
  if (process.platform !== 'win32' || !INTEGRATIONS.wslDistro || !INTEGRATIONS.wslUser) return [];
  const { wslDistro: distro, wslUser: user } = INTEGRATIONS;
  const wslCandidates = [
    { id: 'wsl-claude-cli', bin: 'claude', name: 'WSL Claude Code CLI', roles: ['planner', 'researcher', 'implementer', 'reviewer', 'synthesizer'], extra: ['-p', '{{prompt}}'] },
    { id: 'wsl-codex-cli', bin: 'codex', name: 'WSL Codex CLI', roles: ['planner', 'researcher', 'implementer', 'tester', 'reviewer'], extra: ['exec', '--skip-git-repo-check', '{{prompt}}'] },
    { id: 'wsl-agy-cli', bin: 'agy', name: 'WSL Antigravity CLI', roles: ['planner', 'researcher', 'implementer', 'reviewer'], extra: ['-p', '{{prompt}}'] },
    { id: 'wsl-cursor-cli', bin: 'cursor-agent', name: 'WSL Cursor Agent CLI', roles: ['implementer', 'reviewer', 'researcher'], extra: ['-p', '{{prompt}}'] },
  ];
  const probePaths = wslCandidates.map((c) => `/home/${user}/.local/bin/${c.bin}`);
  try {
    const { stdout } = await execFileAsync(
      'wsl.exe',
      ['-d', distro, '-u', user, '--exec', 'sh', '-c', 'for p in "$@"; do [ -x "$p" ] && echo "$p"; done', 'sh', ...probePaths],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
    ).catch((err) => ({ stdout: String(err?.stdout || '') }));
    const foundSet = new Set(stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    return wslCandidates.flatMap((c) => {
      const remotePath = `/home/${user}/.local/bin/${c.bin}`;
      if (!foundSet.has(remotePath)) return [];
      return [{
        id: c.id, name: c.name, found: true, path: `wsl:${distro}:${remotePath}`, is_wsl: true,
        already_registered: registeredIds.has(c.id),
        suggested_registration: {
          agent_id: c.id, name: c.name, driver: 'generic-cli', roles: c.roles,
          config: { command: 'wsl.exe', args: ['-d', distro, '-u', user, '--exec', remotePath, ...c.extra], prompt_mode: 'arg', timeout_s: 240 },
        },
      }];
    });
  } catch { return []; }
}

async function probeLocalEndpoint(ep) {
  try {
    const res = await fetch(ep.models_url, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { ...ep, reachable: false, models: [] };
    const data = await res.json().catch(() => ({}));
    const models = (Array.isArray(data?.data) ? data.data : [])
      .map((m) => m.id || m.name).filter((s) => typeof s === 'string' && s.trim()).slice(0, 12);
    return { ...ep, reachable: true, models };
  } catch { return { ...ep, reachable: false, models: [] }; }
}

async function locateBinary(binName) {
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const { stdout } = await execFileAsync(cmd, [binName], { encoding: 'utf8', timeout: 2500, windowsHide: true });
    const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const first = lines.find((l) => !/\.(cmd|bat)$/i.test(l));
    if (first) return { path: first, is_shim: false };
    return lines[0] ? { path: lines[0], is_shim: /\.(cmd|bat)$/i.test(lines[0]) } : null;
  } catch { return null; }
}

function slugId(prefix, modelName) {
  const raw = String(modelName || '');
  const clean = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const base = `${prefix}-${clean || 'local'}`;
  if (base.length <= 32) return base;
  const h = createHash('sha1').update(raw).digest('hex').slice(0, 4);
  return `${prefix}-${clean.slice(0, Math.max(1, 32 - prefix.length - 6))}-${h}`.slice(0, 32);
}

export async function discoverLocalAgents(db, deps = {}) {
  const registeredIds = new Set(listAgents(db, { includeDisabled: true }).map((a) => a.id));
  const endpointProbe = deps.probeLocalEndpoint || probeLocalEndpoint;
  const binLocator = deps.locateBinary || locateBinary;
  const envObj = deps.env || process.env;
  const skipWsl = deps.skipWsl === true || Boolean(deps.locateBinary);

  const [endpoints, cliMatches, wslCliMatches] = await Promise.all([
    Promise.all(KNOWN_LOCAL_ENDPOINTS.map((ep) => endpointProbe(ep))),
    Promise.all(KNOWN_CLI_CANDIDATES.map(async (c) => {
      for (const b of c.binaries) {
        const found = await binLocator(b);
        if (found) {
          return {
            id: c.id, name: c.name, found: true, path: found.path, is_shim: found.is_shim,
            already_registered: registeredIds.has(c.id),
            suggested_registration: { agent_id: c.id, name: c.name, driver: 'generic-cli', roles: c.roles, config: c.config_template(found.path) },
          };
        }
      }
      return { id: c.id, name: c.name, found: false, path: null, already_registered: registeredIds.has(c.id) };
    })),
    skipWsl ? Promise.resolve([]) : discoverWslClis(registeredIds),
  ]);

  const desktop_apps = getDesktopAppCandidates(envObj).map((app) => {
    const foundPath = app.paths.find((p) => { try { return Boolean(p) && fs.existsSync(p); } catch { return false; } }) || null;
    return { id: app.id, name: app.name, found: Boolean(foundPath), path: foundPath, launch_args: app.launch_args };
  });

  const local_models = endpoints.filter((ep) => ep.reachable).flatMap((ep) => ep.models.map((model) => {
    const id = slugId(ep.id_prefix, model);
    return {
      endpoint: ep.label, base_url: ep.base_url, model, already_registered: registeredIds.has(id),
      suggested_registration: {
        agent_id: id, name: `${ep.label.split(' ')[0]} ${model}`, driver: 'openai-http',
        roles: ['researcher', 'reviewer', 'synthesizer'], config: { base_url: ep.base_url, model, api_key_env: '' },
      },
    };
  }));

  const cloud_env_ready = KNOWN_CLOUD_ENV_PROVIDERS.map((p) => ({
    id: p.id, name: p.name, env_var: p.env_var,
    env_present: Boolean(envObj[p.env_var] && String(envObj[p.env_var]).trim()),
    already_registered: registeredIds.has(p.id),
    suggested_registration: {
      agent_id: p.id, name: p.name, driver: 'openai-http', roles: p.roles,
      config: { base_url: p.base_url, model: p.model, api_key_env: p.env_var },
    },
  }));

  return {
    scanned_at: nowIso(),
    local_endpoints: endpoints.map(({ id_prefix, label, base_url, reachable, models }) => ({ id_prefix, label, base_url, reachable, model_count: models.length })),
    local_models,
    cli_agents: [...cliMatches, ...wslCliMatches],
    desktop_apps,
    cloud_env_ready,
  };
}
