import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createBatchSession } from '../../kernel/git-batch-session.mjs';

const execFileAsync = promisify(execFile);
const SESSION_POOL = new Map();
const MAX_POOLED_REPOS = 12;

function evictIdlePoolSessions() {
  while (SESSION_POOL.size >= MAX_POOLED_REPOS) {
    let oldestIdleKey = null;
    let oldestTs = Infinity;
    for (const [k, v] of SESSION_POOL.entries()) {
      if (v.session.inFlightCount() === 0 && v.lastUsed < oldestTs) {
        oldestTs = v.lastUsed;
        oldestIdleKey = k;
      }
    }
    if (!oldestIdleKey) break;
    try { SESSION_POOL.get(oldestIdleKey)?.session?.close(); } catch (e) { void e; }
    SESSION_POOL.delete(oldestIdleKey);
  }
}

function getOrCreateBatchSession(repoDir) {
  const key = String(repoDir || '').trim();
  if (!key) throw new Error('repo_dir is required for git-plumbing:batch-read');
  const existing = SESSION_POOL.get(key);
  if (existing) {
    existing.lastUsed = Date.now();
    return existing.session;
  }
  evictIdlePoolSessions();
  const session = createBatchSession(key);
  SESSION_POOL.set(key, { session, lastUsed: Date.now() });
  return session;
}

export async function runGitBatchRead({ repo_dir, spec } = {}) {
  const session = getOrCreateBatchSession(repo_dir);
  try {
    const res = await session.readObject(spec);
    return {
      ok: !res.missing,
      missing: Boolean(res.missing),
      oid: res.oid || null,
      type: res.type || null,
      size: res.size || 0,
      text: res.content ? res.content.toString('utf8') : null,
    };
  } finally {
    if (SESSION_POOL.size > MAX_POOLED_REPOS) evictIdlePoolSessions();
  }
}

export async function runGitExecAsync({ repo_dir, args = [], timeout_ms = 20000 } = {}) {
  if (!repo_dir || !Array.isArray(args) || args.length === 0) {
    throw new Error('repo_dir and non-empty args[] required for git-plumbing:exec-async');
  }
  try {
    const { stdout, stderr } = await execFileAsync('git', ['--no-optional-locks', ...args], {
      cwd: repo_dir,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeout_ms,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return {
      ok: true,
      code: 0,
      stdout_utf8: String(stdout || ''),
      stderr_utf8: String(stderr || ''),
    };
  } catch (err) {
    const code = Number.isInteger(err?.code) ? err.code : 1;
    return {
      ok: false,
      code,
      stdout_utf8: String(err?.stdout || ''),
      stderr_utf8: String(err?.stderr || err?.message || ''),
    };
  }
}

export function closeAllGitBatchSessions() {
  for (const entry of SESSION_POOL.values()) {
    try { entry.session.close(); } catch (e) { void e; }
  }
  SESSION_POOL.clear();
}

process.once('exit', () => {
  closeAllGitBatchSessions();
});

export function registerPack({ registerCapability }) {
  registerCapability('git-plumbing:batch-read', runGitBatchRead, { privileged: false });
  registerCapability('git-plumbing:exec-async', runGitExecAsync, { privileged: true });
}
