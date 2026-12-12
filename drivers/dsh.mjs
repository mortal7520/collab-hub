import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { makeError, PKG_VERSION, raceWithTimeout, resolveRuntimeConfig, safeJsonParse } from '../core/config.mjs';
import { killProcessTree } from '../core/proc.mjs';

const execFileAsync = promisify(execFile);
const DSH_PROBE_CACHE = new Map();
const DSH_PROBE_INFLIGHT = new Map();

const BATON_POOL = new Map();
const DSH_TERMINAL_OK = new Set(['completed', 'done', 'succeeded', 'finished', 'idle', 'ended']);
const DSH_RUNNING = new Set(['running', 'pending', 'queued', 'in_progress', 'dispatched']);
const DSH_FAILED = new Set(['failed', 'error', 'cancelled', 'canceled', 'interrupted', 'aborted', 'timed_out']);
let exitHookInstalled = false;

function destroyBaton(key, entry) {
  if (!entry) return;
  if (key && BATON_POOL.get(key) === entry) BATON_POOL.delete(key);
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  if (entry.closed) return;
  entry.closed = true;
  for (const w of entry.pending.values()) w.reject(makeError('BATON_CLOSED', 'DSH baton worker closed'));
  entry.pending.clear();
  try { entry.rl?.close(); } catch { /* ignore */ }
  killProcessTree(entry.child);
}

export function closeBatonPool() {
  for (const [k, e] of [...BATON_POOL]) destroyBaton(k, e);
}

function getBatonWorker(nodeExe, launcher) {
  const key = `${nodeExe}::${launcher}`;
  const cur = BATON_POOL.get(key);
  if (cur && !cur.closed && cur.child.exitCode === null) return cur;
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => { for (const [k, e] of [...BATON_POOL]) destroyBaton(k, e); });
  }
  const child = spawn(nodeExe, [launcher], { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
  const entry = { key, child, pending: new Map(), nextId: 1, closed: false, rl: null, idleTimer: null, initialized: null };
  const resetIdle = () => {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => { if (entry.pending.size === 0) destroyBaton(key, entry); }, 90000).unref();
  };
  const releaseIfIdle = () => {
    if (entry.pending.size === 0) {
      entry.rl?.pause();
      child.stdout?.unref?.();
      child.stderr?.unref?.();
      child.stdin?.unref?.();
      child.unref();
      resetIdle();
    }
  };
  child.on('exit', () => destroyBaton(key, entry));
  child.on('error', () => destroyBaton(key, entry));
  entry.rl = readline.createInterface({ input: child.stdout });
  entry.rl.on('line', (line) => {
    const msg = safeJsonParse(line.trim());
    if (!msg || msg.id === undefined || !entry.pending.has(msg.id)) return;
    const w = entry.pending.get(msg.id);
    entry.pending.delete(msg.id);
    releaseIfIdle();
    if (msg.error) w.reject(makeError('BATON_RPC_ERROR', msg.error.message || 'Baton error'));
    else w.resolve(msg.result);
  });
  entry.rpc = (method, params, timeoutMs = 45000) => new Promise((resolve, reject) => {
    if (entry.closed) return reject(makeError('BATON_CLOSED', 'Baton worker closed'));
    child.ref();
    child.stdout?.ref?.();
    entry.rl?.resume();
    const id = entry.nextId++;
    const timer = setTimeout(() => {
      entry.pending.delete(id);
      releaseIfIdle();
      reject(makeError('BATON_TIMEOUT', `Baton ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    entry.pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  entry.initialized = entry.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v11', version: PKG_VERSION } }, 30000)
    .then(() => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
      releaseIfIdle();
    })
    .catch((err) => {
      destroyBaton(key, entry);
      throw err;
    });
  BATON_POOL.set(key, entry);
  return entry;
}

async function callDshBaton(toolName, args, cfg = resolveRuntimeConfig(), timeoutMs = 60000) {
  const { nodeExe, batonLauncher } = cfg.integrations;
  if (!batonLauncher || !fs.existsSync(batonLauncher)) throw makeError('DSH_UNCONFIGURED', 'dsh-baton launcher not configured');
  const worker = getBatonWorker(nodeExe, batonLauncher);
  await worker.initialized;
  const raw = await worker.rpc('tools/call', { name: toolName, arguments: args }, timeoutMs);
  if (raw?.isError) throw makeError('DSH_ERROR', (raw.content || []).map((c) => c.text || '').join('\n') || 'DSH tool error');
  const txt = (raw?.content || []).map((c) => c.text || '').join('\n');
  return raw?.structuredContent || safeJsonParse(txt, { raw_text: txt });
}

/**
 * Fixed P0-2 & Important #8 DSH driver:
 * - dsh_send sends `{ cwd, message }`
 * - returns `pending_remote: true` on wait deadline so task enters `dispatched` (never trips breaker)
 * - backs off 1500ms if dsh_wait returns non-blocking `running` status
 */
export async function runDshBatonTurn({
  cwd, prompt, sessionId = null, externalId = null, cfg = resolveRuntimeConfig(),
  onExternalRef = null, stepMs = 180000, pollOnly = false, rpcCaller = null, pollDelayMs = 1500,
} = {}) {
  const call = rpcCaller || ((tool, args, t) => callDshBaton(tool, args, cfg, t));
  let runId = externalId || null;
  let sid = sessionId || null;

  if (!runId) {
    if (pollOnly) throw makeError('MISSING_EXTERNAL_ID', 'Cannot poll DSH task without run_id');
    const sendArgs = { cwd, message: String(prompt || ''), ...(sid ? { session_id: sid, mode: 'followup' } : {}) };
    const sent = await call('dsh_send', sendArgs, 60000);
    runId = sent?.run_id || null;
    sid = sent?.session_id || sid;
    if (runId || sid) onExternalRef?.({ external_id: runId, session_id: sid });
    if (!runId) {
      if (sent?.final_text) return { ok: true, session_id: sid, external_id: null, reattached: false, text: String(sent.final_text).slice(0, 32000) };
      throw makeError('DSH_MISSING_RUN_ID', 'dsh_send did not return a run_id or final_text');
    }
  }

  const deadline = pollOnly ? Date.now() + 1 : Date.now() + Math.max(50, Number(stepMs) || 180000);
  let cursor = null;
  while (true) {
    const waited = await call('dsh_wait', { run_id: runId, ...(cursor ? { cursor } : {}) }, pollOnly ? 15000 : 60000);
    if (waited?.cursor) cursor = waited.cursor;
    if (waited?.needs_input) throw makeError('REMOTE_NEEDS_HUMAN', `DSH run ${runId} paused waiting for human input`, { external_id: runId });
    const st = String(waited?.state || waited?.status || '').toLowerCase();
    if (DSH_FAILED.has(st)) {
      throw makeError('DSH_RUN_FAILED', `DSH run ${runId} ended with state=${st}: ${String(waited?.error || waited?.final_text || '').slice(0, 200)}`);
    }
    if (DSH_TERMINAL_OK.has(st) || (!st && Boolean(waited?.final_text || waited?.reply))) {
      return { ok: true, session_id: sid, external_id: runId, reattached: Boolean(externalId), pending_remote: false, text: String(waited?.final_text || waited?.reply || JSON.stringify(waited)).slice(0, 32000) };
    }
    if (Boolean(waited?.timed_out) || DSH_RUNNING.has(st)) {
      if (pollOnly || Date.now() >= deadline) {
        return {
          ok: true, session_id: sid, external_id: runId, reattached: Boolean(externalId),
          pending_remote: true, text: `DSH run ${runId} still ${st || 'running'} (dispatched; resume or wait for reconciler poll)`,
        };
      }
      if (!waited?.timed_out && pollDelayMs > 0) await new Promise((r) => setTimeout(r, Math.min(pollDelayMs, Math.max(10, deadline - Date.now()))));
      continue;
    }
    throw makeError('DSH_UNKNOWN_STATE', `DSH run ${runId} returned unrecognized state="${st}"`);
  }
}

export async function steerDshSession(task, message, cfg = resolveRuntimeConfig(), rpcCaller = null) {
  const call = rpcCaller || ((tool, args, t) => callDshBaton(tool, args, cfg, t));
  const r = await call('dsh_send', { session_id: task.session_id, cwd: task.project_dir, message: String(message || ''), mode: 'steer' }, 30000);
  return { ok: true, transport: 'dsh-baton:steer', result: r };
}

function isDshServiceArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  const exeBase = String(argv[0] || '').split('/').pop()?.toLowerCase() || '';
  const isRuntimeBin = /^(?:node|python3?(?:\.\d+)?|dsh-web|dsh)$/.test(exeBase);
  if (!isRuntimeBin) return false;
  const scriptArg = String(argv[1] || '');
  if (exeBase === 'dsh-web') return true;
  return /\/(?:dsh-runtimes|dsh-collaboration\/baton|dsh-local-gateway)\//.test(scriptArg)
    && !/\.(?:log|txt|md|bak)$/i.test(scriptArg);
}

async function probeDshVia9pAsync(wslDistro, dshSocket, { baseOverride = null, timeoutMs = 2500, maxProcs = 512 } = {}) {
  if (!baseOverride && !/^[A-Za-z0-9._-]+$/.test(String(wslDistro || ''))) return null;
  if (!dshSocket || !dshSocket.startsWith('/') || dshSocket.includes('..')) return null;
  const base = baseOverride || `//wsl.localhost/${wslDistro}`;
  const idx = dshSocket.lastIndexOf('/');
  const sockDir = idx > 0 ? dshSocket.slice(0, idx) : '/';
  const sockName = dshSocket.slice(idx + 1);
  if (!sockName) return null;

  const deadline = Date.now() + timeoutMs;
  const runScan = async () => {
    const entries = await fs.promises.readdir(`${base}${sockDir}`);
    if (!entries.includes(sockName)) return null;
    const allEntries = await fs.promises.readdir(`${base}/proc`);
    const pids = allEntries.filter((n) => /^\d+$/.test(n)).slice(0, maxProcs);
    let found = null;
    let cursor = 0;
    const concurrency = Math.min(16, pids.length);
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (!found && cursor < pids.length && Date.now() < deadline) {
        const pid = pids[cursor++];
        try {
          const raw = await fs.promises.readFile(`${base}/proc/${pid}/cmdline`, 'utf8');
          const argv = raw.split('\0').filter(Boolean);
          if (isDshServiceArgv(argv)) {
            found = { status: 'online', available: true, detail: `dsh-baton + WSL live (pid ${pid} via 9P)` };
            return;
          }
        } catch { /* process exited or unreadable */ }
      }
    }));
    return found;
  };

  return raceWithTimeout(runScan(), timeoutMs, null);
}

export async function probeDshDriver(cfg = resolveRuntimeConfig(), {
  baseOverride = null, forceWin32 = false, bypassCache = false, execRunner = null,
  cacheTtlMs = 60000, failCacheTtlMs = 5000,
} = {}) {
  const launcher = cfg?.integrations?.batonLauncher;
  if (!launcher || !fs.existsSync(launcher)) return { status: 'offline', available: false, detail: 'dsh-baton launcher not configured' };
  const { wslDistro, wslUser, dshSocket } = cfg.integrations || {};
  if ((process.platform === 'win32' || forceWin32) && wslDistro && wslUser) {
    const cacheKey = `${wslDistro}:${wslUser}:${dshSocket || ''}:${baseOverride || ''}`;
    if (!bypassCache && !execRunner) {
      const hit = DSH_PROBE_CACHE.get(cacheKey);
      if (hit && (Date.now() - hit.ts) < (hit.ok ? cacheTtlMs : failCacheTtlMs)) return hit.res;
      if (DSH_PROBE_INFLIGHT.has(cacheKey)) return DSH_PROBE_INFLIGHT.get(cacheKey);
    }
    let p;
    p = (async () => {
      try {
        const fast9p = await probeDshVia9pAsync(wslDistro, dshSocket, { baseOverride });
        if (fast9p) {
          if (!bypassCache && !execRunner) DSH_PROBE_CACHE.set(cacheKey, { ts: Date.now(), ok: true, res: fast9p });
          return fast9p;
        }
        const checkScript = 'systemctl is-active dsh-web.service >/dev/null 2>&1 && { [ -z "$1" ] || test -S "$1"; } && echo LIVE';
        const runner = execRunner || ((file, args, opts) => execFileAsync(file, args, opts));
        const { stdout } = await runner(
          'wsl.exe',
          ['-d', wslDistro, '-u', wslUser, '--exec', '/bin/sh', '-c', checkScript, '_', String(dshSocket || '')],
          { timeout: 12000, windowsHide: true, encoding: 'utf8' },
        );
        const live = String(stdout || '').includes('LIVE');
        const res = live
          ? { status: 'online', available: true, detail: 'dsh-baton + WSL dsh-web.service live' }
          : { status: 'offline', available: false, detail: 'WSL dsh-web.service inactive or baton socket missing' };
        if (!bypassCache && !execRunner) DSH_PROBE_CACHE.set(cacheKey, { ts: Date.now(), ok: live, res });
        return res;
      } catch {
        const res = { status: 'offline', available: false, detail: 'WSL dsh-web.service probe failed' };
        if (!bypassCache && !execRunner) DSH_PROBE_CACHE.set(cacheKey, { ts: Date.now(), ok: false, res });
        return res;
      } finally {
        if (DSH_PROBE_INFLIGHT.get(cacheKey) === p) DSH_PROBE_INFLIGHT.delete(cacheKey);
      }
    })();
    if (!bypassCache && !execRunner) DSH_PROBE_INFLIGHT.set(cacheKey, p);
    return p;
  }
  return { status: 'online', available: true, detail: 'dsh-baton launcher verified' };
}
