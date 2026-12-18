import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { makeError, nowIso } from './config.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const ACTIVE_CHILDREN = new Map();

function registerActiveChild(key, child) {
  if (!key || !child) return;
  ACTIVE_CHILDREN.set(key, child);
  child.once('close', () => { if (ACTIVE_CHILDREN.get(key) === child) ACTIVE_CHILDREN.delete(key); });
}

export function getActiveChild(key) {
  return ACTIVE_CHILDREN.get(key) || null;
}

function extractLivePid(pidOrChild) {
  const child = typeof pidOrChild === 'object' ? pidOrChild : null;
  const pid = child ? child.pid : Number(pidOrChild);
  if (!Number.isSafeInteger(pid) || pid < 1 || (child && child.exitCode !== null)) return null;
  return { child, pid };
}

export function killProcessTree(pidOrChild) {
  const target = extractLivePid(pidOrChild);
  if (!target) return false;
  const { child, pid } = target;

  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
    } catch {
      try { child?.kill(); } catch { /* ignore already exited */ }
    }
    return true;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch {
    try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
  }
  setTimeout(() => {
    if (!child || child.exitCode === null) {
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }
  }, 600).unref();
  return true;
}

export async function killProcessTreeAsync(pidOrChild) {
  const target = extractLivePid(pidOrChild);
  if (!target) return false;
  const { child, pid } = target;

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, windowsHide: true });
    } catch {
      try { child?.kill(); } catch { /* ignore already exited */ }
    }
    return true;
  }
  return killProcessTree(pidOrChild);
}

export async function getProcessStartTimeAsync(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-Process -Id ${n} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }`,
      ], { encoding: 'utf8', timeout: n === process.pid ? 10000 : 2500, windowsHide: true });
      return String(stdout || '').trim() || null;
    } catch { return null; }
  }
  try {
    const stat = fs.readFileSync(`/proc/${n}/stat`, 'utf8');
    const afterCmd = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return afterCmd[19] ? `jiffies:${afterCmd[19]}` : null;
  } catch { return null; }
}

let cachedSelfIdentity = null;
let inflightSelfIdentity = null;

export function getSelfIdentityAsync() {
  if (cachedSelfIdentity) return Promise.resolve(cachedSelfIdentity);
  if (!inflightSelfIdentity) {
    inflightSelfIdentity = getProcessStartTimeAsync(process.pid)
      .then((startTime) => {
        inflightSelfIdentity = null;
        if (startTime) {
          cachedSelfIdentity = { pid: process.pid, start_time: startTime };
          return cachedSelfIdentity;
        }
        // Never cache a synthetic nowIso() fallback — return null start_time and retry next call
        return { pid: process.pid, start_time: null };
      })
      .catch(() => {
        inflightSelfIdentity = null;
        return { pid: process.pid, start_time: null };
      });
  }
  return inflightSelfIdentity;
}

/**
 * Non-blocking PID + start_time identity check.
 * When `failSafeOnProbeError` is true (e.g. checking a sibling `owner_pid`), a confirmed-alive PID
 * whose start_time lookup times out or hits AccessDenied is treated as alive rather than killed.
 */
export async function isProcessIdentityAliveAsync(pid, expectedStartTime = null, { failSafeOnProbeError = false } = {}) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n < 1) return false;
  try {
    process.kill(n, 0);
  } catch (err) {
    if (err.code === 'ESRCH') return false;
  }
  if (!expectedStartTime) return true;
  const actual = await getProcessStartTimeAsync(n);
  if (!actual) return Boolean(failSafeOnProbeError);
  if (actual === expectedStartTime) return true;
  const tExp = Date.parse(expectedStartTime);
  const tAct = Date.parse(actual);
  return Number.isFinite(tExp) && Number.isFinite(tAct) && Math.abs(tAct - tExp) <= 5000;
}

export function snapshotWindowsProcessTree(pids = []) {
  const list = pids.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
  if (!list.length) return [];
  if (process.platform !== 'win32') {
    return list.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } }).map((pid) => ({ pid, alive: true }));
  }
  try {
    const filter = list.map((p) => `ProcessId=${p} OR ParentProcessId=${p}`).join(' OR ');
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `@(Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId,Name) | ConvertTo-Json -Compress`,
    ], { encoding: 'utf8', timeout: 4000, windowsHide: true }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch { return []; }
}

/**
 * Spawn a child process with shell: false, 4-timeout split (schedule_to_start, heartbeat, step, total),
 * non-blocking start_time capture, bounded output, and clean process-tree teardown.
 */
export function runProcess(command, args = [], {
  cwd = process.cwd(),
  env = process.env,
  stdinText = null,
  keepStdinOpen = false,
  trackKey = null,
  scheduleToStartMs = 15000,
  heartbeatMs = 60000,
  stepMs = 180000,
  totalMs = 300000,
  maxBytes = DEFAULT_MAX_BYTES,
  onSpawn = null,
  onStdoutLine = null,
  onStderrChunk = null,
} = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let started = false;
    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let bytes = 0;
    let lastBeatAt = Date.now();
    const timers = [];

    let child;
    try {
      child = spawn(command, args, {
        cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
        shell: false, windowsHide: true, detached: process.platform !== 'win32',
      });
    } catch (err) {
      reject(makeError(err.code || 'SPAWN_FAILED', `Failed to spawn ${command}: ${err.message}`));
      return;
    }

    if (trackKey) registerActiveChild(trackKey, child);

    const clearAll = () => { for (const t of timers) clearTimeout(t); timers.length = 0; };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearAll();
      if (err) reject(err);
      else resolve(value);
    };
    const abort = (code, msg) => {
      if (settled) return;
      killProcessTree(child);
      try { child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* ignore */ }
      finish(makeError(code, msg, { stdout: stdout.slice(-4000), stderr: stderr.slice(-4000), pid: child.pid }));
    };

    const startTimer = setTimeout(() => {
      if (!started) abort('TIMEOUT_SCHEDULE_TO_START', `Process failed to start within ${scheduleToStartMs}ms`);
    }, scheduleToStartMs);
    const stepTimer = setTimeout(() => abort('TIMEOUT_STEP', `Process step exceeded ${stepMs}ms`), stepMs);
    // A protocol parser may renew this step on verified progress. The total deadline stays fixed.
    const refreshStep = () => { if (!settled) stepTimer.refresh(); };
    const totalTimer = setTimeout(() => abort('TIMEOUT_TOTAL', `Process total deadline exceeded ${totalMs}ms`), totalMs);
    let hbTimer = null;
    const armHeartbeat = () => {
      if (hbTimer) clearTimeout(hbTimer);
      if (!heartbeatMs || heartbeatMs <= 0) return;
      hbTimer = setTimeout(() => {
        if (Date.now() - lastBeatAt >= heartbeatMs) {
          abort('TIMEOUT_HEARTBEAT', `Process emitted no output heartbeat for ${heartbeatMs}ms`);
        } else {
          armHeartbeat();
        }
      }, heartbeatMs);
      timers.push(hbTimer);
    };
    timers.push(startTimer, stepTimer, totalTimer);
    armHeartbeat();

    child.on('spawn', () => {
      started = true;
      lastBeatAt = Date.now();
      const approxStart = nowIso();
      try { onSpawn?.({ pid: child.pid, pid_start_time: approxStart, child }); } catch (err) {
        abort('ON_SPAWN_FAILED', err.message);
        return;
      }
      // Refine exact OS start_time asynchronously only when a caller actually tracks spawn identity (avoids idle PowerShell spawns)
      if (onSpawn) {
        getProcessStartTimeAsync(child.pid).then((exact) => {
          if (exact && !settled && child.exitCode === null) {
            try { onSpawn({ pid: child.pid, pid_start_time: exact, child, refined: true }); } catch { /* ignore */ }
          }
        }).catch(() => {});
      }

      if (stdinText !== null && stdinText !== undefined) {
        try { child.stdin.end(String(stdinText)); } catch (err) { abort('STDIN_WRITE_FAILED', err.message); }
      } else if (!keepStdinOpen) {
        try { child.stdin.end(); } catch { /* ignore */ }
      }
    });

    const stdoutDec = new StringDecoder('utf8');
    const stderrDec = new StringDecoder('utf8');
    child.stdin.on('error', (err) => { if (err.code !== 'EPIPE') abort('STDIN_ERROR', err.message); });
    child.stdout.on('data', (chunk) => {
      lastBeatAt = Date.now();
      bytes += chunk.length;
      if (bytes > maxBytes) { abort('OUTPUT_LIMIT_EXCEEDED', `Process output exceeded ${maxBytes} bytes`); return; }
      const text = typeof chunk === 'string' ? chunk : stdoutDec.write(chunk);
      stdout += text;
      if (onStdoutLine) {
        lineBuf += text;
        let idx;
        while ((idx = lineBuf.indexOf('\n')) >= 0) {
          const line = lineBuf.slice(0, idx).replace(/\r$/, '');
          lineBuf = lineBuf.slice(idx + 1);
          try { onStdoutLine(line, child.stdin, refreshStep); } catch (err) { abort(err.code || 'STREAM_PARSE_ERROR', err.message); return; }
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      lastBeatAt = Date.now();
      const text = typeof chunk === 'string' ? chunk : stderrDec.write(chunk);
      if (stderr.length < 65536) stderr += text.slice(0, 65536 - stderr.length);
      try { onStderrChunk?.(text); } catch { /* ignore */ }
    });
    child.on('error', (err) => finish(makeError(err.code === 'ENOENT' ? 'BIN_NOT_FOUND' : 'SPAWN_ERROR', err.message)));
    child.on('close', (code, signal) => {
      if (settled) return;
      const tailOut = stdoutDec.end();
      if (tailOut) {
        stdout += tailOut;
        if (onStdoutLine) lineBuf += tailOut;
      }
      const tailErr = stderrDec.end();
      if (tailErr && stderr.length < 65536) stderr += tailErr.slice(0, 65536 - stderr.length);
      if (onStdoutLine && lineBuf.trim()) {
        try { onStdoutLine(lineBuf.replace(/\r$/, ''), child.stdin); } catch (err) { finish(err); return; }
      }
      finish(null, { code: code ?? 1, signal: signal || null, stdout, stderr, pid: child.pid });
    });
  });
}
