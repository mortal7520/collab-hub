import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertSafeId, makeError, resolveRuntimeConfig, safeJsonParse, toWslPath } from '../core/config.mjs';
import { runProcess } from '../core/proc.mjs';

const execFileAsync = promisify(execFile);
const MUSE_FAILED = new Set(['failed', 'error', 'cancelled', 'canceled', 'expired']);
const MUSE_RUNNING = new Set(['pending', 'queued', 'running', 'in_progress', 'dispatched', 'accepted', 'waiting', 'delivered', 'claimed', 'processing', 'started']);
const MUSE_DONE = new Set(['completed', 'done', 'succeeded', 'replied', 'answered']);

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
    throw makeError('MUSE_ERROR', (res.stderr || res.stdout || `exit ${res.code}`).slice(0, 240));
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

function probeMuseVia9p(wslDistro, musePublisherSocket) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(wslDistro || ''))) return null;
  if (!musePublisherSocket || !musePublisherSocket.startsWith('/') || musePublisherSocket.includes('..')) return null;
  const base = `//wsl.localhost/${wslDistro}`;
  try {
    const idx = musePublisherSocket.lastIndexOf('/');
    const sockDir = idx > 0 ? musePublisherSocket.slice(0, idx) : '/';
    const sockName = musePublisherSocket.slice(idx + 1);
    if (!sockName || !fs.readdirSync(`${base}${sockDir}`).includes(sockName)) return null;
    const rp = safeJsonParse(fs.readFileSync(`${base}${sockDir}/runtime-process.json`, 'utf8'), null);
    const pid = Number(rp?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const cmd = fs.readFileSync(`${base}/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    if (/tincan-workbench|workswarm-muse-relay/i.test(cmd)) {
      return { status: 'online', available: true, detail: `muse tailnet relay live (pid ${pid} via 9P)` };
    }
    return null;
  } catch { return null; }
}

export async function probeMuseDriver(cfg = resolveRuntimeConfig()) {
  const { wslDistro, wslUser, museOperatorClient, musePublisherSocket } = cfg.integrations || {};
  if (!museOperatorClient || !musePublisherSocket || (process.platform === 'win32' && (!wslDistro || !wslUser))) {
    return { status: 'offline', available: false, detail: 'muse tailnet unconfigured' };
  }
  if (process.platform === 'win32') {
    const fast9p = probeMuseVia9p(wslDistro, musePublisherSocket);
    if (fast9p) return fast9p;
    try {
      await execFileAsync('wsl.exe', ['-d', wslDistro, '-u', wslUser, '--exec', '/usr/bin/test', '-S', musePublisherSocket], { timeout: 12000, windowsHide: true });
      return { status: 'online', available: true, detail: 'muse tailnet Unix socket live' };
    } catch {
      return { status: 'offline', available: false, detail: 'muse tailnet relay socket offline' };
    }
  }
  return fs.existsSync(musePublisherSocket)
    ? { status: 'online', available: true, detail: 'muse tailnet Unix socket live' }
    : { status: 'offline', available: false, detail: 'muse tailnet relay socket offline' };
}
