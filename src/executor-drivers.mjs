import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { APP_VERSION, INTEGRATIONS, toWslPath } from './config.mjs';
import { clampInt, makeError, safeJsonParse, sha256Hex } from './kernel/util.mjs';
import { killProcessTree } from './process-tree.mjs';
import { resolveSpawnCommand, validateDriverConfig } from './registry.mjs';
import { privateTurnDirectory, turnTemporaryEnvironment } from './turn-directory.mjs';

export { killProcessTree, sha256Hex };

const execFileAsync = promisify(execFile);
const MAX_DRIVER_BYTES = 2 * 1024 * 1024;
export const QUOTA_429_PATTERN = /\b429\b|quota|rate.?limit|cool(?:ing)?\s*down|too many requests|capacity|resource\s+has\s+been\s+exhausted|exhausted/i;

export const isAckOnlyText = (text) => !String(text || '').trim() || /^(ack|acknowledged|ok|received|queued|accepted|working|in progress|收到|已收到)[\s.!！。-]*$/i.test(String(text).trim());

export function uuidv5Url(name) {
  const hash = createHash('sha1').update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex')).update(Buffer.from(name, 'utf8')).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function canonicalGoJson(value) {
  const sortDeep = (v) => (Array.isArray(v) ? v.map(sortDeep)
    : (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v));
  return JSON.stringify(sortDeep(value)).replaceAll('&', '\\u0026').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

export async function callBatonTool(toolName, args, { timeoutMs = 75000, nodeExe = INTEGRATIONS.nodeExe, launcher = INTEGRATIONS.batonLauncher } = {}) {
  if (process.env.DSH_PEER_WORKER === '1') throw new Error('Recursive DSH dispatch is forbidden from inside a DSH peer worker.');
  const child = spawn(nodeExe, [launcher], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map();
  let nextId = 1;
  let stderrBuf = '';
  let closed = false;
  const rejectAll = (err) => { if (!closed) { closed = true; for (const w of pending.values()) w.reject(err); pending.clear(); } };

  child.on('error', (err) => rejectAll(makeError(err.code || 'BATON_SPAWN_ERROR', `Baton spawn error: ${err.message}`)));
  child.on('exit', (code, signal) => { if (pending.size > 0) rejectAll(makeError('BATON_EXIT_PREMATURE', `Baton exited prematurely (code=${code}, signal=${signal}): ${stderrBuf.slice(-300)}`)); });
  child.stdin.on('error', (err) => rejectAll(makeError('BATON_STDIN_ERROR', `Baton stdin error: ${err.message}`)));
  child.stderr.on('data', (c) => { stderrBuf = (stderrBuf + c.toString('utf8')).slice(-4000); });
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const msg = safeJsonParse(line.trim());
    if (!msg || msg.id === undefined || !pending.has(msg.id)) return;
    const w = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) w.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    else w.resolve(msg.result);
  });
  const rpc = (method, params, ms) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error('Baton transport already closed'));
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(makeError('BATON_TIMEOUT_UNCERTAIN', `Baton RPC ${method} timed out after ${ms}ms`)); }, ms);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); } catch (err) {
      clearTimeout(timer); pending.delete(id); reject(makeError('BATON_WRITE_UNCERTAIN', `Baton write failed: ${err.message}`));
    }
  });
  try {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub', version: APP_VERSION } }, 20000);
    try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`); } catch { /* ignore */ }
    const raw = await rpc('tools/call', { name: toolName, arguments: args }, timeoutMs);
    if (raw?.isError) throw new Error(`Baton tool ${toolName} returned error: ${(raw.content || []).map((c) => c.text || '').join('\n') || 'unknown'}`);
    let structured = raw?.structuredContent;
    if (!structured || typeof structured !== 'object') {
      structured = (raw?.content || []).map((i) => (i.type === 'text' ? safeJsonParse(i.text) : null)).find((p) => p && typeof p === 'object');
    }
    return structured || { raw_text: (raw?.content || []).map((c) => c.text || '').join('\n') };
  } finally {
    closed = true; rl.close();
    try { child.stdin.end(); } catch { /* ignore */ }
    setTimeout(() => killProcessTree(child), 300).unref();
  }
}

export async function runMuseOperator(method, route, payloadWinPath = null) {
  const args = ['-d', INTEGRATIONS.wslDistro, '-u', INTEGRATIONS.wslUser, '--exec', 'python3', INTEGRATIONS.museOperatorClient, '--socket', INTEGRATIONS.musePublisherSocket, method, route, ...(payloadWinPath ? ['--body-file', toWslPath(payloadWinPath)] : [])];
  try {
    const { stdout } = await execFileAsync('wsl.exe', args, { encoding: 'utf8', timeout: 50000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    return JSON.parse(stdout.trim());
  } catch (err) {
    const parsed = err.stdout ? safeJsonParse(String(err.stdout).trim()) : null;
    if (parsed !== null) return parsed;
    throw makeError('MUSE_OPERATOR_UNCERTAIN', `Muse operator ${method} ${route} failed; inspect original mapping before retrying (${err.message})`);
  }
}

export async function callClaudeWorkerClient(method, params) {
  return new Promise((resolve, reject) => {
    const child = spawn(INTEGRATIONS.nodeExe, [INTEGRATIONS.claudeWorkerClient], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let out = '';
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); fn(val); } };
    const timer = setTimeout(() => { killProcessTree(child); done(reject, makeError('WORKER_CLIENT_TIMEOUT_UNKNOWN', 'Claude worker client timed out; inspect original receipt')); }, 80000);
    child.on('error', (e) => done(reject, makeError('WORKER_CLIENT_UNAVAILABLE', `Claude worker spawn error: ${e.message}`)));
    child.stdin.on('error', () => { /* ignore EPIPE */ });
    child.stdout.on('data', (c) => { out += c.toString('utf8'); if (out.length > MAX_DRIVER_BYTES) { killProcessTree(child); done(reject, makeError('WORKER_RESPONSE_TOO_LARGE', 'Claude worker response exceeded 2MB cap')); } });
    child.on('close', () => {
      const parsed = safeJsonParse(out.trim());
      if (!parsed || typeof parsed !== 'object') done(reject, makeError('WORKER_CLIENT_UNKNOWN', 'Claude worker returned non-JSON response'));
      else if (parsed.ok === true) done(resolve, parsed.result);
      else done(reject, makeError(parsed.error?.code || 'WORKER_CLIENT_UNKNOWN', `Claude worker error: ${parsed.error?.code || 'UNKNOWN'}`));
    });
    try { child.stdin.write(JSON.stringify({ method, params, relay_directory: INTEGRATIONS.claudeWorkerRelayDir })); child.stdin.end(); } catch (err) { done(reject, makeError('WORKER_CLIENT_UNKNOWN', `Claude worker write error: ${err.message}`)); }
  });
}

export function classifyDshWait(result) {
  if (!result || typeof result !== 'object') return 'running';
  if (result.needs_input || ['needs_input', 'needs_resume', 'goal_stalled'].includes(result.state)) return 'needs_input';
  if (result.state === 'cancelled') return 'cancelled';
  if (['failed', 'interrupted'].includes(result.state)) return 'failed';
  if (result.timed_out || result.harness_down) return 'running';
  if (result.state === 'completed') {
    if (['blocked', 'paused'].includes(result.goal?.phase)) return 'needs_input';
    if (result.goal?.phase === 'active') return result.goal.activation === 'disarmed' ? 'needs_input' : 'running';
    return result.goal?.ended_since_run ? 'running' : 'completed';
  }
  if (result.state === 'goal_ended') return ['complete', 'completed'].includes(result.ended_because) ? 'completed' : 'needs_input';
  return 'running';
}

export const extractDshText = (result) => (
  typeof result?.final_text === 'string' && result.final_text.trim()
    ? result.final_text.trim()
    : (Array.isArray(result?.rounds) ? result.rounds.map((r) => r.final_text || r.summary || '').filter((s) => typeof s === 'string' && s.trim()).join('\n\n').trim() : '')
);

export function detectClaude429(receipt, err = null) {
  const haystack = [
    err?.code, err?.message, receipt?.error?.code, receipt?.error?.message, receipt?.failureReason,
    receipt?.stderr, receipt?.output, receipt?.diagnostic?.code, receipt?.diagnostic?.reason, receipt?.diagnostic?.message,
  ].filter(Boolean).join(' | ');
  return { is429: QUOTA_429_PATTERN.test(haystack), detail: haystack.slice(0, 300) };
}

export async function runGenericCliDriver(agent, {
  cwd, prompt, taskId = null, runKey = null, streamKey = null, db = null, activeRuns = null, appendTaskLog = null, ensureCancelWatcher = null,
}) {
  const cfg = agent.config || {};
  const command = cfg.command;
  if (!command) throw new Error(`generic-cli agent "${agent.id}" has no command configured`);
  const timeoutMs = clampInt(cfg.timeout_s, 10, 600, 120) * 1000;
  const rawArgs = Array.isArray(cfg.args) ? cfg.args : [];
  const argv = rawArgs.map((a) => String(a).replace(/\{\{(prompt|cwd)\}\}/g, (_, k) => (k === 'prompt' ? String(prompt ?? '') : String(cwd ?? ''))));
  const useStdin = cfg.prompt_mode === 'stdin' || !rawArgs.some((a) => String(a).includes('{{prompt}}'));
  const effectiveRunKey = runKey || taskId;
  const spawnSpec = resolveSpawnCommand(command, argv);

  const childEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  for (const key of (cfg.env_allow || [])) if (!['tmp', 'temp', 'tmpdir'].includes(key.toLowerCase()) && process.env[key] !== undefined) childEnv[key] = process.env[key];

  return new Promise((resolve, reject) => {
    const { directory, removeTemp, registerChild } = privateTurnDirectory(cwd ?? '.', { recoverable: true });
    const env = { ...childEnv, ...turnTemporaryEnvironment(directory) };
    if (process.platform === 'win32' && /^wsl(?:\.exe)?$/i.test(path.win32.basename(command))) {
      env.WSLENV = [...String(env.WSLENV ?? '').split(':').filter((k) => k && !/^(?:temp|tmp|tmpdir)(?:\/|$)/i.test(k)), 'TEMP/up', 'TMP/up', 'TMPDIR/up'].join(':');
    }
    let child;
    try { child = spawn(spawnSpec.command, spawnSpec.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true }); } catch (err) { removeTemp(); throw err; }

    let drainTimer;
    let uncertainIO = false;
    let stdout = '';
    let stderr = '';
    let settled = false;
    let cancelled = false;
    let childClosed = false;
    let cancelReason = null;
    const { promise: exitedPromise, resolve: resolveExited } = Promise.withResolvers();
    child.once('close', () => { clearTimeout(drainTimer); removeTemp({ uncertain: uncertainIO }); });
    try { registerChild(child.pid); } catch (err) { uncertainIO = true; killProcessTree(child); child.on('error', () => removeTemp({ uncertain: true })); reject(err); return; }

    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); if (effectiveRunKey) activeRuns?.delete(effectiveRunKey); fn(v); } };
    child.once('exit', () => {
      drainTimer = setTimeout(() => { uncertainIO = true; finish(reject, makeError('GENERIC_CLI_OUTPUT_OPEN', 'Output pipes remained open after the CLI exited')); child.stdout.destroy(); child.stderr.destroy(); }, 1500);
      drainTimer.unref();
    });
    if (taskId) {
      appendTaskLog?.(taskId, 'system', `[start] ${command} (${agent.id}, pid=${child.pid || 'n/a'})`, db);
      activeRuns?.set(effectiveRunKey, {
        kind: 'generic-cli', pid: child.pid || null, taskId, db, streamKey,
        async cancel(reason) {
          if (cancelled) return exitedPromise.then(() => childClosed);
          cancelled = true; uncertainIO = true; cancelReason = reason || 'Cancelled by operator';
          killProcessTree(child);
          await Promise.race([exitedPromise, new Promise((r) => setTimeout(r, 2500))]);
          const exited = childClosed || child.exitCode !== null || child.signalCode !== null;
          if (exited) finish(reject, makeError('TASK_CANCELLED', cancelReason));
          return exited;
        },
      });
      ensureCancelWatcher?.(db);
    }
    const timer = setTimeout(() => { uncertainIO = true; killProcessTree(child); finish(reject, makeError('GENERIC_CLI_TIMEOUT', `generic-cli "${agent.id}" timed out after ${timeoutMs}ms`)); }, timeoutMs);
    child.on('error', (err) => { childClosed = true; resolveExited(); finish(reject, makeError(err.code || 'GENERIC_CLI_SPAWN', `generic-cli spawn error: ${err.message}`)); });
    child.stdin.on('error', () => { /* ignore EPIPE */ });
    child.stdout.on('data', (c) => { const s = c.toString('utf8'); if (stdout.length < MAX_DRIVER_BYTES) stdout += s; if (taskId) appendTaskLog?.(taskId, 'stdout', s, db); });
    child.stderr.on('data', (c) => { const s = c.toString('utf8'); if (stderr.length < 256 * 1024) stderr += s; if (taskId) appendTaskLog?.(taskId, 'stderr', s, db); });
    child.on('close', (code) => {
      childClosed = true; resolveExited();
      if (cancelled) finish(reject, makeError('TASK_CANCELLED', cancelReason || 'Cancelled by operator'));
      else if (code === 0) { if (taskId) appendTaskLog?.(taskId, 'system', '[exit 0]', db); finish(resolve, { stdout: stdout.trim(), stderr: stderr.trim(), exitCode: 0 }); }
      else { if (taskId) appendTaskLog?.(taskId, 'system', `[exit ${code}]`, db); finish(reject, makeError(`GENERIC_CLI_EXIT_${code}`, `generic-cli exited ${code}: ${(stderr || stdout).slice(0, 400)}`)); }
    });
    try { if (useStdin) child.stdin.write(prompt); child.stdin.end(); } catch { /* ignore */ }
  });
}

async function readBoundedResponseText(res, agentId) {
  const capErr = () => makeError('HTTP_AGENT_RESPONSE_TOO_LARGE', `HTTP response from ${agentId} exceeded ${MAX_DRIVER_BYTES} byte cap`);
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_DRIVER_BYTES) throw capErr();
    return text;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder('utf-8');
  let text = '';
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if ((total += value.byteLength) > MAX_DRIVER_BYTES) { try { await reader.cancel(); } catch { /* ignore */ } throw capErr(); }
    text += dec.decode(value, { stream: true });
  }
  return text + dec.decode();
}

export async function runOpenAiHttpDriver(agent, {
  prompt, taskId = null, runKey = null, streamKey = null, db = null, activeRuns = null, appendTaskLog = null, ensureCancelWatcher = null,
}) {
  const cfg = validateDriverConfig('openai-http', agent.config || {});
  const effectiveRunKey = runKey || taskId;
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.api_key_env) {
    const key = process.env[cfg.api_key_env];
    if (!key) throw makeError('HTTP_AGENT_MISSING_ENV_KEY', `Environment variable ${cfg.api_key_env} is not set for agent "${agent.id}"`);
    headers.Authorization = `Bearer ${key}`;
  }
  const messages = [...(cfg.system_prompt ? [{ role: 'system', content: cfg.system_prompt }] : []), { role: 'user', content: prompt }];
  const timeoutMs = clampInt(cfg.timeout_s, 10, 300, 90) * 1000;
  const controller = new AbortController();
  let cancelled = false;
  let httpSettled = false;
  const { promise: settledPromise, resolve: resolveSettled } = Promise.withResolvers();
  if (taskId) {
    appendTaskLog?.(taskId, 'system', `[http] POST ${cfg.base_url}/chat/completions (model=${cfg.model})`, db);
    activeRuns?.set(effectiveRunKey, {
      kind: 'openai-http', taskId, db, streamKey,
      async cancel(reason) { cancelled = true; controller.abort(new Error(reason || 'Cancelled by operator')); await Promise.race([settledPromise, new Promise((r) => setTimeout(r, 1500))]); return httpSettled; },
    });
    ensureCancelWatcher?.(db);
  }
  try {
    const signal = AbortSignal.any ? AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]) : controller.signal;
    const res = await fetch(`${cfg.base_url}/chat/completions`, { method: 'POST', headers, redirect: 'error', signal, body: JSON.stringify({ model: cfg.model, messages, max_tokens: cfg.max_tokens || 4096 }) });
    const text = await readBoundedResponseText(res, agent.id);
    if (res.status === 429) throw makeError('HTTP_AGENT_429', `HTTP 429 rate limit on ${agent.id}: ${text.slice(0, 240)}`);
    if (!res.ok) throw makeError(`HTTP_AGENT_${res.status}`, `HTTP ${res.status} from ${agent.id}: ${text.slice(0, 240)}`);
    const data = JSON.parse(text);
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw makeError('HTTP_AGENT_EMPTY', `Empty completion from ${agent.id}`);
    if (taskId) appendTaskLog?.(taskId, 'stdout', content.trim().slice(0, 2000), db);
    return { content: content.trim(), usage: data.usage || null, model: data.model || cfg.model, id: data.id || null };
  } catch (err) {
    if (cancelled) throw makeError('TASK_CANCELLED', 'Cancelled by operator');
    throw err;
  } finally { httpSettled = true; resolveSettled(); if (effectiveRunKey) activeRuns?.delete(effectiveRunKey); }
}
