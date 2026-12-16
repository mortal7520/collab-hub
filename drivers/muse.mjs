import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertSafeId, makeError, raceWithTimeout, resolveRuntimeConfig, safeJsonParse, toWslPath } from '../core/config.mjs';
import { runProcess } from '../core/proc.mjs';

const execFileAsync = promisify(execFile);
const MUSE_PROBE_CACHE = new Map();
const MUSE_PROBE_INFLIGHT = new Map();
const MUSE_FAILED = new Set(['failed', 'error', 'cancelled', 'canceled', 'expired']);
const MUSE_RUNNING = new Set(['pending', 'queued', 'running', 'in_progress', 'dispatched', 'accepted', 'waiting', 'delivered', 'claimed', 'processing', 'started']);
const MUSE_DONE = new Set(['completed', 'done', 'succeeded', 'replied', 'answered']);

export function museFailure(res) {
  const diagnostic = [res.stderr, res.stdout].join('\n').replaceAll('\0', '');
  if (/Wsl\/Service\/WSAETIMEDOUT/i.test(diagnostic)) return 'Wsl/Service/WSAETIMEDOUT';
  const code = diagnostic.match(/Wsl\/(?:[a-z0-9_-]+\/){0,4}[a-z0-9_-]+/i);
  return code?.[0] || ('Muse operator exit ' + (res.code ?? 'unknown'));
}

async function callMuseOperator(method, route, bodyObj = null, cfg = resolveRuntimeConfig()) {
  const { wslDistro, wslUser, museOperatorClient, musePublisherSocket } = cfg.integrations;
  if (!museOperatorClient || !musePublisherSocket || (process.platform === 'win32' && (!wslDistro || !wslUser))) {
    throw makeError('MUSE_UNCONFIGURED', 'Muse tailnet operator not configured');
  }
  const tmpFile = bodyObj ? path.join(cfg.dataDir, `muse-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.json`) : null;
  if (tmpFile) {
    fs.mkdirSync(path.dirname(tmpFile), { recursive: true });
    fs.writeFileSync(tmpFile, JSON.stringify(bodyObj), 'utf8');
  }
  try {
    const pyArgs = [museOperatorClient, '--socket', musePublisherSocket, method, route, ...(tmpFile ? ['--body-file', process.platform === 'win32' ? toWslPath(tmpFile) : tmpFile] : [])];
    const res = process.platform === 'win32'
      ? await runProcess('wsl.exe', ['-d', wslDistro, '-u', wslUser, '--exec', 'python3', ...pyArgs], { stepMs: 45000, totalMs: 50000, heartbeatMs: 45000 })
      : await runProcess('python3', pyArgs, { stepMs: 45000, totalMs: 50000, heartbeatMs: 45000 });
    const parsed = safeJsonParse(res.stdout.trim(), null);
    if (parsed !== null) {
      if (parsed.ok === false) {
        const errDetail = parsed.result?.error || parsed.error || `Muse HTTP ${parsed.http_status || res.code}`;
        throw makeError('MUSE_OPERATOR_ERROR', String(errDetail).slice(0, 240), { http_status: parsed.http_status });
      }
      return parsed.result ?? parsed;
    }
    throw makeError('MUSE_ERROR', museFailure(res));
  } finally {
    if (tmpFile) try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
}

function parseMuseTaskPoll(polled, taskKey) {
  const upstream = polled?.upstream || polled || {};
  const reqObj = upstream?.request || {};
  const replyObj = upstream?.reply || null;
  const status = String(reqObj.status || upstream.status || polled?.state || '').toLowerCase();
  const requestId = polled?.request_id || reqObj.id || null;

  if (status === 'needs_input' || upstream.needs_input) {
    throw makeError('REMOTE_NEEDS_HUMAN', `Muse task ${taskKey} needs human coordinator input (request=${requestId || 'unknown'})`, {
      external_id: taskKey, request_id: requestId,
    });
  }
  if (MUSE_FAILED.has(status)) {
    throw makeError('MUSE_TASK_FAILED', `Muse task ${taskKey} ended with status=${status}`);
  }
  const replyBody = replyObj?.body ?? replyObj?.text ?? polled?.reply ?? polled?.result ?? null;
  if (replyBody || (replyObj && Number(replyObj.generation) > 0) || MUSE_DONE.has(status)) {
    return {
      done: true, request_id: requestId,
      reply_generation: Number(replyObj?.generation || 0) || null,
      text: String(replyBody || JSON.stringify(polled)).slice(0, 32000),
    };
  }
  if (status && !MUSE_RUNNING.has(status)) {
    throw makeError('MUSE_UNKNOWN_STATE', `Muse task ${taskKey} returned unrecognized status="${status}"`);
  }
  return { done: false, request_id: requestId, status: status || 'running' };
}

export async function runMuseTailnetTurn({
  cwd, prompt, role = 'researcher', externalId = null, trackKey = null,
  cfg = resolveRuntimeConfig(), onExternalRef = null, stepMs = 180000,
  pollOnly = false, operatorCaller = null,
} = {}) {
  const call = operatorCaller || ((m, r, b) => callMuseOperator(m, r, b, cfg));
  let taskKey = externalId || null;

  if (!taskKey) {
    if (pollOnly) throw makeError('MISSING_EXTERNAL_ID', 'Cannot poll Muse task without task_id');
    taskKey = assertSafeId(trackKey || `muse_${Date.now()}`, 'muse_task_id');
    const body = {
      task_id: taskKey,
      envelope: {
        task_id: taskKey, actor_id: 'muse',
        role: String(role || 'researcher').trim() || 'researcher',
        prompt: String(prompt || ''), project_dir: cwd || '',
      },
    };
    const published = await call('POST', '/publish', body);
    const reqId = published?.request_id || null;
    onExternalRef?.({ external_id: taskKey, session_id: reqId });
    if (pollOnly) return { ok: true, external_id: taskKey, session_id: reqId, reattached: false, pending_remote: true, text: `Published Muse task ${taskKey}` };
  }

  const deadline = pollOnly ? Date.now() + 1 : Date.now() + Math.max(30000, Number(stepMs) || 180000);
  while (true) {
    const polled = await call('GET', `/tasks/${encodeURIComponent(taskKey)}`, null);
    const state = parseMuseTaskPoll(polled, taskKey);
    if (state.done) {
      return {
        ok: true, external_id: taskKey, session_id: state.request_id,
        reply_generation: state.reply_generation, reattached: Boolean(externalId),
        pending_remote: false, text: state.text,
      };
    }
    if (pollOnly || Date.now() >= deadline) {
      return {
        ok: true, external_id: taskKey, session_id: state.request_id,
        reattached: Boolean(externalId), pending_remote: true,
        text: `Muse task ${taskKey} still ${state.status} (dispatched; resume to re-check without resending)`,
      };
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
}

/**
 * Strictly read-only helper for local `muse-tools/cli.py` (`extract-tincan`).
 * NEVER auto-approves or invokes Tier-3 writes — preserves `manual_coordinator_attestation`.
 */
export function extractMuseToolsEnvelope(tincanTaskFile, cfg = resolveRuntimeConfig()) {
  const cli = cfg?.integrations?.museToolsCli || path.resolve(cfg.workspaceRoot, 'agent-workbench', 'muse-tools', 'cli.py');
  if (!fs.existsSync(cli)) return { ok: false, skipped: true, reason: 'muse-tools cli.py not found' };
  const raw = execFileSync('python', [cli, 'extract-tincan', '--tincan-task-file', tincanTaskFile], {
    encoding: 'utf8', timeout: 10000, windowsHide: true,
  });
  return { ok: true, tool: 'muse-tools:extract-tincan', attestation_required: true, data: safeJsonParse(raw, { raw }) };
}

function isMuseRelayArgv(argv, expectedExe = '') {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  const exe0 = String(argv[0] || '');
  const exeBase = exe0.split('/').pop()?.toLowerCase() || '';
  const exeMatches = /tincan-workbench/.test(exeBase) || (expectedExe && exe0 === expectedExe);
  if (!exeMatches) return false;
  return argv.includes('relay') || argv.some((a) => a === 'workswarm-muse-relay');
}

async function probeMuseVia9pAsync(wslDistro, musePublisherSocket, { baseOverride = null, timeoutMs = 2500 } = {}) {
  if (!baseOverride && !/^[A-Za-z0-9._-]+$/.test(String(wslDistro || ''))) return null;
  if (!musePublisherSocket || !musePublisherSocket.startsWith('/') || musePublisherSocket.includes('..')) return null;
  const base = baseOverride || `//wsl.localhost/${wslDistro}`;
  const idx = musePublisherSocket.lastIndexOf('/');
  const sockDir = idx > 0 ? musePublisherSocket.slice(0, idx) : '/';
  const sockName = musePublisherSocket.slice(idx + 1);
  if (!sockName) return null;

  const runCheck = async () => {
    const entries = await fs.promises.readdir(`${base}${sockDir}`);
    if (!entries.includes(sockName)) return null;
    const rawRp = await fs.promises.readFile(`${base}${sockDir}/runtime-process.json`, 'utf8');
    const rp = safeJsonParse(rawRp, null);
    const pid = Number(rp?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const rawCmd = await fs.promises.readFile(`${base}/proc/${pid}/cmdline`, 'utf8');
    const argv = rawCmd.split('\0').filter(Boolean);
    if (isMuseRelayArgv(argv, String(rp?.executable || ''))) {
      return { status: 'online', available: true, detail: `muse tailnet relay live (pid ${pid} via 9P)` };
    }
    return null;
  };

  return raceWithTimeout(runCheck(), timeoutMs, null);
}

export async function probeMuseDriver(cfg = resolveRuntimeConfig(), {
  baseOverride = null, forceWin32 = false, bypassCache = false, execRunner = null,
  cacheTtlMs = 60000, failCacheTtlMs = 5000,
} = {}) {
  const { wslDistro, wslUser, museOperatorClient, musePublisherSocket } = cfg.integrations || {};
  if (!museOperatorClient || !musePublisherSocket || ((process.platform === 'win32' || forceWin32) && (!wslDistro || !wslUser))) {
    return { status: 'offline', available: false, detail: 'muse tailnet unconfigured' };
  }
  if (process.platform === 'win32' || forceWin32) {
    const key = `${wslDistro}:${wslUser}:${musePublisherSocket}:${baseOverride || ''}`;
    if (!bypassCache && !execRunner) {
      const hit = MUSE_PROBE_CACHE.get(key);
      if (hit && (Date.now() - hit.ts) < (hit.ok ? cacheTtlMs : failCacheTtlMs)) return hit.res;
      if (MUSE_PROBE_INFLIGHT.has(key)) return MUSE_PROBE_INFLIGHT.get(key);
    }
    let p;
    p = (async () => {
      try {
        const fast9p = await probeMuseVia9pAsync(wslDistro, musePublisherSocket, { baseOverride });
        if (fast9p) {
          if (!bypassCache && !execRunner) MUSE_PROBE_CACHE.set(key, { ts: Date.now(), ok: true, res: fast9p });
          return fast9p;
        }
        const runner = execRunner || ((file, args, opts) => execFileAsync(file, args, opts));
        // Verify socket exists AND live process listens (not just a stale socket file)
        const pyCheck = 'import socket,sys; s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); s.settimeout(2); s.connect(sys.argv[1]); s.close(); print("LIVE")';
        const { stdout } = await runner(
          'wsl.exe',
          ['-d', wslDistro, '-u', wslUser, '--exec', 'python3', '-c', pyCheck, musePublisherSocket],
          { timeout: 12000, windowsHide: true, encoding: 'utf8' },
        );
        const live = String(stdout || '').includes('LIVE');
        const res = live
          ? { status: 'online', available: true, detail: 'muse tailnet Unix socket live' }
          : { status: 'offline', available: false, detail: 'muse tailnet relay socket offline' };
        if (!bypassCache && !execRunner) MUSE_PROBE_CACHE.set(key, { ts: Date.now(), ok: live, res });
        return res;
      } catch {
        const res = { status: 'offline', available: false, detail: 'muse tailnet relay socket offline' };
        if (!bypassCache && !execRunner) MUSE_PROBE_CACHE.set(key, { ts: Date.now(), ok: false, res });
        return res;
      } finally {
        if (MUSE_PROBE_INFLIGHT.get(key) === p) MUSE_PROBE_INFLIGHT.delete(key);
      }
    })();
    if (!bypassCache && !execRunner) MUSE_PROBE_INFLIGHT.set(key, p);
    return p;
  }
  return fs.existsSync(musePublisherSocket)
    ? { status: 'online', available: true, detail: 'muse tailnet Unix socket live' }
    : { status: 'offline', available: false, detail: 'muse tailnet relay socket offline' };
}
