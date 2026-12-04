/**
 * CollabHub v6.0 — High-Throughput Zero-Dependency Git Plumbing Engine
 *
 * Eliminates Windows `git.exe` CreateProcess overhead (~30ms/spawn) via:
 * 1. Persistent `git cat-file --batch-command` session pooling (N blobs in 1 process).
 * 2. Bounded async `execFile` worker pools (non-blocking event loop for parallel `merge-tree`).
 * 3. Physical Local Worktree Pool Tier-A ceiling (`default 8`, max `16` on Windows NTFS).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createBatchSession } from './kernel/git-batch-session.mjs';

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

/** Keep the legacy multi-read API and its per-object error results. */
export function createGitCatFileBatchSession(cwd, options) {
  const { readObject, close } = createBatchSession(cwd, options);
  const readManyBlobs = async (specs) => Promise.all((specs || []).map(
    (spec) => readObject(spec).catch((error) => ({ missing: true, error: error.message })),
  ));
  return { readObject, readManyBlobs, close };
}
