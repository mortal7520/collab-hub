/**
 * CollabHub v6.0 — High-Throughput Zero-Dependency Git Plumbing Engine
 *
 * Eliminates Windows `git.exe` CreateProcess overhead (~30ms/spawn) via:
 * 1. Persistent `git cat-file --batch-command` session pooling (N blobs in 1 process).
 * 2. Bounded async `execFile` worker pools (non-blocking event loop for parallel `merge-tree`).
 * 3. Physical Local Worktree Pool Tier-A ceiling (`default 8`, max `16` on Windows NTFS).
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const TIER_A_DEFAULT_WORKTREE_CAP = Number(process.env.COLLAB_HUB_TIER_A_WORKTREE_CAP || 8);
export const TIER_A_MAX_WORKTREE_CAP = 16;

export function getTierAWorktreeCap() {
  return Math.max(1, Math.min(TIER_A_MAX_WORKTREE_CAP, Number(TIER_A_DEFAULT_WORKTREE_CAP) || 8));
}

/**
 * Non-blocking async git invocation (`--no-optional-locks`, prompt disabled).
 */
export async function execGitAsync(cwd, args, { timeoutMs = 15000, maxBuffer = 8 * 1024 * 1024 } = {}) {
  const { stdout, stderr } = await execFileAsync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { stdout: String(stdout || ''), stderr: String(stderr || '') };
}

/**
 * Run independent async tasks with a strict concurrency cap (avoids Windows process storms).
 */
export async function mapWithConcurrency(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  const cap = Math.max(1, Math.min(8, Number(concurrency) || 4));
  const results = new Array(list.length);
  let cursor = 0;
  async function worker() {
    while (cursor < list.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(list[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(cap, list.length) }, () => worker()));
  return results;
}

/**
 * Persistent `git cat-file --batch-command` session for reading many blobs/objects
 * without spawning a new `git.exe` per file. Auto-closes after `idleMs`.
 */
export function createGitCatFileBatchSession(cwd, { idleMs = 30000 } = {}) {
  let proc = null;
  let idleTimer = null;
  let buf = Buffer.alloc(0);
  const queue = [];

  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => close(), idleMs);
    idleTimer.unref?.();
  };

  const failAll = (err) => {
    while (queue.length > 0) {
      const job = queue.shift();
      job.reject(err);
    }
  };

  const drainBuffer = () => {
    while (queue.length > 0) {
      const head = queue[0];
      if (!head.header) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
        buf = buf.subarray(nl + 1);
        const parts = line.split(' ');
        if (parts[parts.length - 1] === 'missing') {
          queue.shift();
          head.resolve({ missing: true, oid: parts[0], type: null, size: 0, content: null });
          continue;
        }
        const size = Number(parts[2] || 0);
        head.header = { oid: parts[0], type: parts[1] || 'blob', size };
        if (head.infoOnly) {
          queue.shift();
          head.resolve({ missing: false, ...head.header, content: null });
          continue;
        }
      }
      const need = head.header.size + 1; // trailing LF
      if (buf.length < need) return;
      const content = buf.subarray(0, head.header.size);
      buf = buf.subarray(need);
      queue.shift();
      head.resolve({ missing: false, ...head.header, content: Buffer.from(content) });
    }
  };

  const ensureProc = () => {
    if (proc && !proc.killed && proc.exitCode === null) {
      resetIdle();
      return proc;
    }
    buf = Buffer.alloc(0);
    proc = spawn('git', ['--no-optional-locks', 'cat-file', '--batch-command'], {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    proc.stdout.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      drainBuffer();
    });
    proc.on('error', (err) => {
      proc = null;
      failAll(err);
    });
    proc.on('exit', () => {
      proc = null;
      if (queue.length > 0) failAll(new Error('git cat-file --batch-command exited unexpectedly'));
    });
    resetIdle();
    return proc;
  };

  const readObject = (spec, { infoOnly = false } = {}) => new Promise((resolve, reject) => {
    const clean = String(spec || '').replace(/[\r\n\0]/g, '');
    if (!clean) {
      reject(new Error('Empty git object spec'));
      return;
    }
    const p = ensureProc();
    queue.push({ header: null, infoOnly, resolve, reject });
    p.stdin.write(`${infoOnly ? 'info' : 'contents'} ${clean}\n`);
  });

  const readManyBlobs = async (specs) => {
    const out = await Promise.all((specs || []).map((s) => readObject(s).catch((err) => ({ missing: true, error: err.message }))));
    return out;
  };

  const close = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (proc) {
      try { proc.stdin.end(); } catch {}
      try { proc.kill(); } catch {}
      proc = null;
    }
  };

  return { readObject, readManyBlobs, close };
}
