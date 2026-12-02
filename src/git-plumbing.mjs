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

const VALID_GIT_OBJECT_TYPES = new Set(['blob', 'tree', 'commit', 'tag']);

/**
 * Persistent `git cat-file --batch-command` session for reading many blobs/objects
 * without spawning a new `git.exe` per file. Auto-closes after `idleMs`.
 */
export function createGitCatFileBatchSession(cwd, { idleMs = 30000 } = {}) {
  let proc = null;
  let idleTimer = null;
  let chunks = [];
  let bufferedBytes = 0;
  const queue = [];

  const resetBuffer = () => {
    chunks = [];
    bufferedBytes = 0;
  };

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

  const teardownProc = (err = null) => {
    const oldProc = proc;
    proc = null;
    resetBuffer();
    if (oldProc) {
      try { oldProc.removeAllListeners(); } catch {}
      try { oldProc.stdout?.removeAllListeners(); } catch {}
      try { oldProc.stdin?.removeAllListeners(); } catch {}
      try { oldProc.stdin?.on('error', () => {}); } catch {}
      try { oldProc.stdin?.end(); } catch {}
      try { oldProc.kill(); } catch {}
    }
    if (err) failAll(err);
  };

  const findNewlineOffset = () => {
    let offset = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      const idx = chunks[i].indexOf(0x0a);
      if (idx !== -1) return offset + idx;
      offset += chunks[i].length;
    }
    return -1;
  };

  const consumeBytes = (n) => {
    if (n <= 0) return Buffer.alloc(0);
    if (chunks.length === 1 && chunks[0].length === n) {
      const exact = chunks[0];
      chunks = [];
      bufferedBytes = 0;
      return exact;
    }
    if (chunks.length > 0 && chunks[0].length >= n) {
      const first = chunks[0];
      const out = first.subarray(0, n);
      if (first.length === n) {
        chunks.shift();
      } else {
        chunks[0] = first.subarray(n);
      }
      bufferedBytes -= n;
      return out;
    }
    const taken = [];
    let remaining = n;
    while (remaining > 0 && chunks.length > 0) {
      const c = chunks[0];
      if (c.length <= remaining) {
        taken.push(c);
        chunks.shift();
        remaining -= c.length;
      } else {
        taken.push(c.subarray(0, remaining));
        chunks[0] = c.subarray(remaining);
        remaining = 0;
      }
    }
    bufferedBytes -= n;
    return Buffer.concat(taken, n);
  };

  const drainBuffer = () => {
    while (queue.length > 0) {
      const head = queue[0];
      if (!head.header) {
        const nl = findNewlineOffset();
        if (nl === -1) return;
        const lineBuf = consumeBytes(nl + 1);
        const line = lineBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
        const parts = line.split(' ');
        if (parts.length >= 2 && parts[parts.length - 1] === 'missing') {
          queue.shift();
          head.resolve({ missing: true, oid: parts.slice(0, -1).join(' '), type: null, size: 0, content: null });
          continue;
        }
        const size = parts.length === 3 && /^\d+$/.test(parts[2]) ? Number(parts[2]) : NaN;
        if (
          parts.length !== 3
          || !VALID_GIT_OBJECT_TYPES.has(parts[1])
          || !Number.isInteger(size)
          || size < 0
        ) {
          teardownProc(new Error(`Unexpected git cat-file header: ${line.slice(0, 120)}`));
          return;
        }
        head.header = { oid: parts[0], type: parts[1], size };
        if (head.infoOnly) {
          queue.shift();
          head.resolve({ missing: false, ...head.header, content: null });
          continue;
        }
      }
      const need = head.header.size + 1; // trailing LF
      if (bufferedBytes < need) return;
      const frame = consumeBytes(need);
      const content = Buffer.from(frame.subarray(0, head.header.size));
      queue.shift();
      head.resolve({ missing: false, ...head.header, content });
    }
  };

  const ensureProc = () => {
    if (proc && !proc.killed && proc.exitCode === null) {
      resetIdle();
      return proc;
    }
    resetBuffer();
    const spawned = spawn('git', ['--no-optional-locks', 'cat-file', '--batch-command'], {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    proc = spawned;
    spawned.stdin.on('error', (err) => {
      if (proc === spawned) {
        teardownProc(err);
      }
    });
    spawned.stdout.on('data', (chunk) => {
      if (proc !== spawned) return;
      chunks.push(chunk);
      bufferedBytes += chunk.length;
      drainBuffer();
    });
    spawned.on('error', (err) => {
      if (proc === spawned) {
        teardownProc(err);
      }
    });
    spawned.on('exit', () => {
      if (proc === spawned) {
        proc = null;
        resetBuffer();
        if (queue.length > 0) failAll(new Error('git cat-file --batch-command exited unexpectedly'));
      }
    });
    resetIdle();
    return spawned;
  };

  const readObject = (spec, { infoOnly = false } = {}) => new Promise((resolve, reject) => {
    const clean = String(spec || '').replace(/[\r\n\0]/g, '');
    if (!clean) {
      reject(new Error('Empty git object spec'));
      return;
    }
    const p = ensureProc();
    queue.push({ header: null, infoOnly, resolve, reject });
    try {
      p.stdin.write(`${infoOnly ? 'info' : 'contents'} ${clean}\n`);
    } catch (err) {
      teardownProc(err);
    }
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
    teardownProc(new Error('git cat-file batch session closed'));
  };

  return { readObject, readManyBlobs, close };
}
