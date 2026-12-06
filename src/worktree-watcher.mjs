/**
 * CollabHub v9.0 — Live Worktree `fs.watch` Broadcaster (`BG-6`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { getBusStreamKey } from './db.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from './event-bus.mjs';
import { clampInt, nowIso } from './kernel/util.mjs';

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '.cache', 'coverage']);
const FALLBACK_SUBDIRS = ['src', 'web', 'test', 'lib'];
const IGNORED_SUFFIX_RE = /(?:\.tmp|~|\.swp|\.swo|\.lock|\.crdownload)$/;

function shouldIgnoreRelPath(rawName) {
  if (!rawName) return false;
  const rel = String(rawName).replaceAll('\\', '/').replace(/^\.\//, '');
  if (!rel) return false;
  const segments = rel.split('/');
  if (segments.some((seg) => IGNORED_DIRS.has(seg))) return true;
  if (segments.slice(0, -1).some((seg) => seg.startsWith('.collabhub-tmp-'))) return true;
  return IGNORED_SUFFIX_RE.test(segments[segments.length - 1] || '');
}

function openCrossPlatformWatchers(dirPath, onFileEvent) {
  const handles = [];
  const attach = (targetDir, prefix = '', recursive = false) => {
    const watcher = fs.watch(targetDir, { recursive, persistent: false }, (_eventType, filename) => {
      const nameStr = filename ? String(filename).replaceAll('\\', '/') : '';
      onFileEvent(prefix ? (nameStr ? `${prefix}/${nameStr}` : prefix) : nameStr);
    });
    watcher.on('error', () => null);
    handles.push(watcher);
  };
  try {
    attach(dirPath, '', true);
    return handles;
  } catch (err) {
    if (!['ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'ENOSPC', 'EPERM', 'ENOSYS'].includes(String(err?.code || ''))) throw err;
    for (const h of handles) { try { h.close(); } catch { /* ignore watcher close */ } }
    handles.length = 0;
  }
  try { attach(dirPath, '', false); } catch { /* ignore root fallback error */ }
  for (const sub of FALLBACK_SUBDIRS) {
    const subDir = path.join(dirPath, sub);
    try { if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) attach(subDir, sub, false); }
    catch { /* ignore fallback subdir error */ }
  }
  return handles;
}

export function createWorktreeWatcher(db, { debounceMs = 250, reconcileIntervalMs = 5000, maxWatchers = 8 } = {}) {
  const entries = new Map();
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
    if (entry.timer) clearTimeout(entry.timer);
    for (const w of entry.watchers) { try { w.close(); } catch { /* ignore close error */ } }
    entry.watchers = [];
    entry.pendingFiles.clear();
  };

  const flushEntry = (taskId) => {
    const entry = entries.get(taskId);
    if (!entry) return;
    entry.timer = null;
    if (closed || entry.pendingFiles.size === 0) { entry.pendingFiles.clear(); return; }
    const files = [...entry.pendingFiles].slice(0, 20);
    const totalCount = entry.pendingFiles.size;
    entry.pendingFiles.clear();
    dirtyEpoch += 1;
    hubBus.publish('worktree.changed', {
      [DB_STREAM_KEY_SYM]: getBusStreamKey(db) || streamKey,
      task_id: taskId, branch_name: entry.branchName, changed_files: files, count: totalCount,
      summary: `${totalCount} file change(s) in ${entry.branchName || taskId}`,
    });
  };

  const addEntry = (row) => {
    const dir = row.worktree_path;
    if (!dir || !fs.existsSync(dir)) return;
    const entry = { dir, branchName: row.branch_name || row.task_id, watchers: [], pendingFiles: new Set(), timer: null };
    const onFileEvent = (rel) => {
      if (closed || !rel || shouldIgnoreRelPath(rel)) return;
      try { if (fs.statSync(path.join(dir, rel)).isDirectory()) return; }
      catch { if (/^\.collabhub-tmp-[a-zA-Z0-9]{6}$/.test(path.basename(rel))) return; }
      entry.pendingFiles.add(rel);
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => flushEntry(row.task_id), debounceMs);
      entry.timer.unref?.();
    };
    try { entry.watchers = openCrossPlatformWatchers(dir, onFileEvent); } catch { return; }
    if (entry.watchers.length > 0) entries.set(row.task_id, entry);
  };

  const getStatus = () => ({
    enabled: !closed, started, watched_count: entries.size,
    watched_task_ids: [...entries.keys()], dirty_epoch: dirtyEpoch, last_reconciled_at: lastReconciledAt,
  });

  const reconcile = () => {
    if (closed || !db || db.isOpen === false) return getStatus();
    let activeRows = [];
    try {
      activeRows = db.prepare("SELECT task_id, branch_name, worktree_path FROM worktrees WHERE state = 'active' ORDER BY updated_at DESC LIMIT ?")
        .all(clampInt(maxWatchers, 1, 32, 8));
    } catch { return getStatus(); }

    const activeById = new Map();
    for (const r of activeRows) if (r?.task_id && r?.worktree_path && fs.existsSync(r.worktree_path)) activeById.set(r.task_id, r);
    for (const [taskId, existing] of entries.entries()) {
      const target = activeById.get(taskId);
      if (!target || target.worktree_path !== existing.dir) teardownEntry(taskId);
    }
    for (const [taskId, row] of activeById.entries()) if (!entries.has(taskId)) addEntry(row);
    lastReconciledAt = nowIso();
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

  return {
    start() {
      if (closed || started) return getStatus();
      started = true;
      reconcile();
      intervalTimer = setInterval(reconcile, Math.max(500, Number(reconcileIntervalMs) || 5000));
      intervalTimer.unref?.();
      hubBus.on('hub-event', onHubEvent);
      return getStatus();
    },
    reconcile, getStatus, getDirtyEpoch: () => dirtyEpoch,
    close() {
      if (closed) return;
      closed = true;
      hubBus.off('hub-event', onHubEvent);
      if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
      for (const taskId of [...entries.keys()]) teardownEntry(taskId);
    },
  };
}

export default { createWorktreeWatcher };
