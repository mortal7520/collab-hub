/**
 * CollabHub v5 — Live Worktree `fs.watch` Broadcaster (`BG-6`)
 *
 * Watches active isolated worktrees with zero external dependencies, debounces bursts
 * per worktree, ignores `.git/` and build/cache trees, and publishes `worktree.changed`
 * events solely over the in-memory `hubBus` -> SSE channel (no SQLite `events` bloat).
 */
import fs from 'node:fs';
import path from 'node:path';
import { getBusStreamKey } from './db.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from './event-bus.mjs';

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '.cache', 'coverage']);
const FALLBACK_SUBDIRS = ['src', 'web', 'test', 'lib'];

function shouldIgnoreRelPath(rawName) {
  if (!rawName) return false;
  const rel = String(rawName).replaceAll('\\', '/').replace(/^\.\//, '');
  if (!rel) return false;
  const segments = rel.split('/');
  for (const seg of segments) {
    if (IGNORED_DIRS.has(seg)) return true;
  }
  if (segments.slice(0, -1).some(seg => seg.startsWith('.collabhub-tmp-'))) return true;
  const base = segments[segments.length - 1] || '';
  if (
    base.endsWith('.tmp')
    || base.endsWith('~')
    || base.endsWith('.swp')
    || base.endsWith('.swo')
    || base.endsWith('.lock')
    || base.endsWith('.crdownload')
  ) {
    return true;
  }
  return false;
}

function openCrossPlatformWatchers(dirPath, onFileEvent) {
  const handles = [];
  const attach = (targetDir, prefix = '', recursive = false) => {
    const watcher = fs.watch(targetDir, { recursive, persistent: false }, (_eventType, filename) => {
      const nameStr = filename ? String(filename).replaceAll('\\', '/') : '';
      const rel = prefix ? (nameStr ? `${prefix}/${nameStr}` : prefix) : nameStr;
      onFileEvent(rel);
    });
    watcher.on('error', () => {});
    handles.push(watcher);
  };

  try {
    attach(dirPath, '', true);
    return handles;
  } catch (err) {
    const code = String(err?.code || '');
    if (!['ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'ENOSPC', 'EPERM', 'ENOSYS'].includes(code)) {
      throw err;
    }
    for (const h of handles) {
      try { h.close(); } catch {}
    }
    handles.length = 0;
  }

  try {
    attach(dirPath, '', false);
  } catch { /* ignore root fallback error */ }

  for (const sub of FALLBACK_SUBDIRS) {
    const subDir = path.join(dirPath, sub);
    try {
      if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
        attach(subDir, sub, false);
      }
    } catch { /* ignore fallback subdir error */ }
  }
  return handles;
}

export function createWorktreeWatcher(db, {
  debounceMs = 250,
  reconcileIntervalMs = 5000,
  maxWatchers = 8,
} = {}) {
  const entries = new Map(); // task_id -> { dir, branchName, watchers, pendingFiles, timer }
  let intervalTimer = null;
  let closed = false;
  let started = false;
  let lastReconciledAt = null;
  let dirtyEpoch = 1;
  const streamKey = getBusStreamKey(db);

  const teardownEntry = (taskId) => {
    const entry = entries.get(taskId);
    if (!entry) return;
    entries.delete(taskId);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    for (const w of entry.watchers) {
      try { w.close(); } catch {}
    }
    entry.watchers = [];
    entry.pendingFiles.clear();
  };

  const flushEntry = (taskId) => {
    const entry = entries.get(taskId);
    if (!entry) return;
    entry.timer = null;
    if (closed || entry.pendingFiles.size === 0) {
      entry.pendingFiles.clear();
      return;
    }
    const files = [...entry.pendingFiles].slice(0, 20);
    const totalCount = entry.pendingFiles.size;
    entry.pendingFiles.clear();
    dirtyEpoch += 1;
    hubBus.publish('worktree.changed', {
      [DB_STREAM_KEY_SYM]: getBusStreamKey(db) || streamKey,
      task_id: taskId,
      branch_name: entry.branchName,
      changed_files: files,
      count: totalCount,
      summary: `${totalCount} file change(s) in ${entry.branchName || taskId}`,
    });
  };

  const addEntry = (row) => {
    const dir = row.worktree_path;
    if (!dir || !fs.existsSync(dir)) return;
    const entry = {
      dir,
      branchName: row.branch_name || row.task_id,
      watchers: [],
      pendingFiles: new Set(),
      timer: null,
    };
    const onFileEvent = (rel) => {
      if (closed || shouldIgnoreRelPath(rel)) return;
      if (rel) {
        try {
          if (fs.statSync(path.join(dir, rel)).isDirectory()) return;
        } catch {
          // A completed turn can remove its mkdtemp directory before this event arrives.
          if (/^\.collabhub-tmp-[a-zA-Z0-9]{6}$/.test(path.basename(rel))) return;
        }
      } else {
        return;
      }
      entry.pendingFiles.add(rel);
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => flushEntry(row.task_id), debounceMs);
      entry.timer.unref?.();
    };
    try {
      entry.watchers = openCrossPlatformWatchers(dir, onFileEvent);
    } catch {
      return;
    }
    if (entry.watchers.length === 0) return;
    entries.set(row.task_id, entry);
  };

  const reconcile = () => {
    if (closed || !db || db.isOpen === false) return getStatus();
    let activeRows = [];
    try {
      activeRows = db.prepare(`
        SELECT task_id, branch_name, worktree_path
        FROM worktrees
        WHERE state = 'active'
        ORDER BY updated_at DESC
        LIMIT ?
      `).all(Math.max(1, Math.min(32, Number(maxWatchers) || 8)));
    } catch {
      return getStatus();
    }

    const activeById = new Map();
    for (const r of activeRows) {
      if (r?.task_id && r?.worktree_path && fs.existsSync(r.worktree_path)) {
        activeById.set(r.task_id, r);
      }
    }

    for (const [taskId, existing] of entries.entries()) {
      const target = activeById.get(taskId);
      if (!target || target.worktree_path !== existing.dir) {
        teardownEntry(taskId);
      }
    }

    for (const [taskId, row] of activeById.entries()) {
      if (!entries.has(taskId)) {
        addEntry(row);
      }
    }

    lastReconciledAt = new Date().toISOString();
    return getStatus();
  };

  const onHubEvent = (evt) => {
    if (closed) return;
    const evtType = String(evt?.type || '');
    if (!evtType.startsWith('worktree.') || evtType === 'worktree.changed') return;
    const evtStreamKey = evt?.[DB_STREAM_KEY_SYM] || null;
    const curStreamKey = getBusStreamKey(db) || streamKey;
    if (evtStreamKey && curStreamKey && evtStreamKey !== curStreamKey) return;
    reconcile();
  };

  function getStatus() {
    return {
      enabled: !closed,
      started,
      watched_count: entries.size,
      watched_task_ids: [...entries.keys()],
      dirty_epoch: dirtyEpoch,
      last_reconciled_at: lastReconciledAt,
    };
  }

  function getDirtyEpoch() {
    return dirtyEpoch;
  }

  function start() {
    if (closed || started) return getStatus();
    started = true;
    reconcile();
    intervalTimer = setInterval(reconcile, Math.max(500, Number(reconcileIntervalMs) || 5000));
    intervalTimer.unref?.();
    hubBus.on('hub-event', onHubEvent);
    return getStatus();
  }

  function close() {
    if (closed) return;
    closed = true;
    hubBus.off('hub-event', onHubEvent);
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    for (const taskId of [...entries.keys()]) {
      teardownEntry(taskId);
    }
  }

  return { start, reconcile, getStatus, getDirtyEpoch, close };
}

export default { createWorktreeWatcher };
