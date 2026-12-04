import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openSync, closeSync, linkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const helper = fileURLToPath(new URL('./task-env-linux.py', import.meta.url));
const usage = [
  'collab-hub env create --dir PROJECT [--role review|implement] [--revision GIT_COMMIT]',
  'collab-hub env handoff --id IMPLEMENTATION_UUID',
  'collab-hub env run --id UUID -- PROGRAM [ARG...]',
  'collab-hub env ask --id UUID --prompt TEXT [--provider CLAUDE_PROVIDER]',
  'collab-hub env mcp --id UUID',
  'collab-hub env export --id UUID [--output NEW_PATCH]',
  'collab-hub env list | status --id UUID',
  'collab-hub env remove --id UUID',
].join('\n');

function guestLauncher() {
  if (process.platform === 'linux') return ['python3', helper];
  if (process.platform !== 'win32') throw new Error('Task environments require Linux or Windows with WSL2.');
  const args = process.env.COLLAB_HUB_ENV_DISTRO ? ['--distribution', process.env.COLLAB_HUB_ENV_DISTRO] : [];
  const probe = spawnSync('wsl.exe', [...args, '--cd', '/', '--exec', 'wslpath', '-a', '-u', helper], {encoding:'utf8',windowsHide:true});
  if (probe.status !== 0 || !probe.stdout?.trim().startsWith('/')) {
    throw new Error('Could not resolve the environment backend in the configured WSL distribution.');
  }
  const store = process.env.COLLAB_HUB_ENV_STORE;
  const backend = store === undefined ? [] : ['/usr/bin/env', 'COLLAB_HUB_ENV_STORE=' + store];
  return ['wsl.exe', ...args, '--cd', '/', '--exec', ...backend, 'python3', probe.stdout.trim()];
}

function finished(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
  });
}

function gitRevision(dir, revision) {
  const result = spawnSync('git', ['-C', dir, 'rev-parse', '--verify', '--end-of-options', revision + '^{commit}'], {encoding:'utf8'});
  if (result.status !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.stdout.trim())) {
    throw new Error('No commit matched the requested revision in this project.');
  }
  return result.stdout.trim();
}

export async function taskEnvCli(args) {
  const [action, ...rest] = args;
  if (!action || action === 'help') { console.log(usage); return 0; }
  const separator = rest.indexOf('--');
  const guest = separator === -1 ? [] : rest.slice(separator + 1);
  const definitions = {create:['id','dir','role','revision'],handoff:['id'],run:['id'],ask:['id','prompt','provider'],mcp:['id'],status:['id'],list:[],export:['id','output'],remove:['id']};
  if (!Object.hasOwn(definitions, action)) throw new Error(usage);
  const options = Object.fromEntries(definitions[action].map(name => [name, {type:'string'}]));
  if (action === 'run') options['mcp-control-stdin'] = {type:'boolean'};
  const { values } = parseArgs({args:separator < 0 ? rest : rest.slice(0, separator),options});
  if ((action === 'run') !== (separator >= 0 && guest.length > 0) || (action !== 'run' && separator >= 0)) throw new Error(usage);
  const id = values.id ?? (action === 'create' ? randomUUID() : '');
  if (action !== 'list' && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) throw new Error('Supply the task environment UUID with --id.');
  if (action === 'ask') {
    if (!values.prompt) throw new Error('Supply a task with --prompt.');
    const { runClaudeTaskEnvironment } = await import('./session-task-environment.mjs');
    console.log(JSON.stringify(await runClaudeTaskEnvironment({id,prompt:values.prompt,provider:values.provider})));
    return 0;
  }
  if (action === 'mcp') {
    const { serveTaskEnvironment } = await import('./task-env-mcp.mjs');
    await serveTaskEnvironment(id);
    return 0;
  }
  const [command, ...prefix] = guestLauncher();
  const start = (params, stdio) => spawn(command, [...prefix, ...params], {stdio,windowsHide:true});
  if (action === 'create') {
    const role = values.role ?? 'review';
    if (!values.dir || !['review','implement'].includes(role)) throw new Error(usage);
    const sha = gitRevision(values.dir, values.revision ?? 'HEAD');
    const receiver = start(['create','--id',id,'--revision',sha,'--role',role], ['pipe','inherit','inherit']);
    const archive = spawn('git', ['-C',values.dir,'archive','--format=tar',sha], {stdio:['ignore','pipe','inherit'],windowsHide:true});
    receiver.stdin.on('error', err => { if (err.code !== 'EPIPE') archive.kill(); });
    archive.stdout.pipe(receiver.stdin);
    receiver.once('close', code => { if (code !== 0 && archive.exitCode === null) archive.kill(); });
    const [sent, received] = await Promise.all([finished(archive),finished(receiver)]);
    return received || sent;
  }
  const params = action === 'list' ? [action] : [action,'--id',id];
  if (action === 'handoff') params.push('--destination', randomUUID());
  if (action === 'run') {
    if (values['mcp-control-stdin']) params.push('--mcp-control-stdin');
    params.push('--',...guest);
  }
  if (!values.output) return finished(start(params, 'inherit'));
  const staged = path.join(path.dirname(values.output), '.collabhub-export-' + randomUUID());
  const fd = openSync(staged, 'wx', 0o600);
  try {
    let code;
    try { code = await finished(start(params, ['inherit', fd, 'inherit'])); }
    finally { closeSync(fd); }
    if (code === 0) linkSync(staged, values.output);
    return code;
  } finally { unlinkSync(staged); }
}
