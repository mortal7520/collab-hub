import type { QueryClient } from '@tanstack/react-query';
import { isStaticDemoMode } from './api';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';

export interface WorkbenchDebugApi {
  getOverviewFetchCount: () => number;
  getOverviewInvalidationCount: () => number;
  getSseCursor: () => string;
  getSseStatus: () => string;
  getLogCount: (taskId: string) => number;
  isHydrated: () => boolean;
}

declare global {
  interface Window {
    __COLLABHUB_DEBUG__?: WorkbenchDebugApi;
  }
}

export function attachWorkbenchDebugApi() {
  if (typeof window === 'undefined') return;
  window.__COLLABHUB_DEBUG__ = {
    getOverviewFetchCount: () => useWorkbenchStore.getState().overviewHttpFetchCount,
    getOverviewInvalidationCount: () => useWorkbenchStore.getState().overviewInvalidationCount,
    getSseCursor: () => useWorkbenchStore.getState().sseCursor,
    getSseStatus: () => useWorkbenchStore.getState().sseStatus,
    getLogCount: (taskId: string) => (useWorkbenchStore.getState().logsByTask[taskId] || []).length,
    isHydrated: () => useWorkbenchStore.getState().hydratedAfterHello,
  };
}

/**
 * OpenMausBot frame-buffer SSE hydration client.
 * Buffers live frames until the server `hello` handshake cursor arrives,
 * writes `task.log` frames directly into Zustand ring buffers (0 `/api/overview`
 * refetches), and debounces structural/diff invalidations.
 */
export function startWorkbenchSse(queryClient: QueryClient): () => void {
  attachWorkbenchDebugApi();
  const store = useWorkbenchStore.getState();

  if (isStaticDemoMode()) {
    store.setSseStatus('demo');
    store.markHelloReceived('e12-l24');
    const now = new Date().toISOString();
    store.seedTaskLogs('demo-run-01', [
      { id: 'demo-1', log_id: 1, task_id: 'demo-run-01', stream: 'stdout', text: '[codex] analyzing route guards in src/routes-v4.mjs', at: now },
      { id: 'demo-2', log_id: 2, task_id: 'demo-run-01', stream: 'stdout', text: '[codex] added HTTP 409 lock state guard + typed schema validation', at: now },
      { id: 'demo-3', log_id: 3, task_id: 'demo-run-01', stream: 'stdout', text: '[verify] node --test test/v4-collab-core.test.mjs -> 14/14 passed', at: now },
    ]);
    store.seedTaskLogs('demo-ui-02', [
      { id: 'demo-ui-1', log_id: 4, task_id: 'demo-ui-02', stream: 'stdout', text: '[claude] inspecting hairline border tokens across light & dark schemes', at: now },
      { id: 'demo-ui-2', log_id: 5, task_id: 'demo-ui-02', stream: 'stdout', text: '[claude] aligning DiffReviewPane keyboard focus ring contrast', at: now },
    ]);
    store.pushEvent({
      id: 'demo-evt-1',
      cursor: 'e12-l24',
      type: 'handoff.validated',
      task_id: 'demo-run-01',
      actor: 'codex',
      summary: 'Typed handoff contract validated for demo-run-01',
      at: now,
    });
    return () => {};
  }

  let closed = false;
  let hydrated = false;
  let pendingFrames: Array<{ payload: Record<string, unknown>; lastEventId: string }> = [];
  let structuralTimer: ReturnType<typeof setTimeout> | null = null;
  let graphTimer: ReturnType<typeof setTimeout> | null = null;
  const diffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const stepTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const scheduleStepInvalidate = (taskId: string) => {
    if (!taskId || stepTimers.has(taskId)) return;
    const timer = setTimeout(() => {
      stepTimers.delete(taskId);
      if (closed) return;
      queryClient.invalidateQueries({ queryKey: ['v5-task-steps', taskId] });
    }, 350);
    stepTimers.set(taskId, timer);
  };

  const scheduleStructuralInvalidate = () => {
    if (structuralTimer) return;
    structuralTimer = setTimeout(() => {
      structuralTimer = null;
      if (closed) return;
      useWorkbenchStore.getState().bumpOverviewInvalidation();
      useWorkbenchStore.getState().bumpStructural();
      queryClient.invalidateQueries({ queryKey: ['overview'] });
      queryClient.invalidateQueries({ queryKey: ['v4-review-inbox'] });
    }, 120);
  };

  const scheduleGraphInvalidate = () => {
    if (graphTimer) return;
    graphTimer = setTimeout(() => {
      graphTimer = null;
      if (closed) return;
      useWorkbenchStore.getState().bumpGraph();
      queryClient.invalidateQueries({ queryKey: ['v5-topology'] });
      queryClient.invalidateQueries({ queryKey: ['v4-collisions'] });
    }, 150);
  };

  const scheduleDiffInvalidate = (taskId: string) => {
    if (!taskId || diffTimers.has(taskId)) return;
    const timer = setTimeout(() => {
      diffTimers.delete(taskId);
      if (closed) return;
      queryClient.invalidateQueries({ queryKey: ['v5-worktree-diff', taskId] });
      queryClient.invalidateQueries({ queryKey: ['worktree-comments', taskId] });
      queryClient.invalidateQueries({ queryKey: ['v5-worktree-file-diff', taskId] });
    }, 120);
    diffTimers.set(taskId, timer);
  };

  const applyFrame = (data: Record<string, unknown>, lastEventId: string) => {
    const evtType = String(data.type || data.event_type || '');
    const taskId = typeof data.task_id === 'string' ? data.task_id : '';
    const at = String(data.at || data.created_at || new Date().toISOString());

    if (evtType === 'task.log') {
      const logId = typeof data.log_id === 'number' ? data.log_id : undefined;
      const entryId = logId != null
        ? `log:${logId}`
        : `log:${taskId}:${at}:${String(data.text || '').slice(0, 48)}`;
      useWorkbenchStore.getState().pushTaskLog({
        id: entryId,
        log_id: logId,
        task_id: taskId || 'global',
        stream: String(data.stream || 'stdout'),
        text: String(data.text || ''),
        at,
      });
      if (taskId) scheduleStepInvalidate(taskId);
      // Critical Wave 1 invariant: NEVER invalidate /api/overview on task.log bursts.
      return;
    }

    if (evtType === 'sync.reset') {
      scheduleStructuralInvalidate();
      scheduleGraphInvalidate();
      return;
    }

    if (evtType && evtType !== 'heartbeat' && evtType !== 'hello') {
      const evId = data.id != null ? `ev:${data.id}` : `ev:${evtType}:${taskId}:${at}`;
      useWorkbenchStore.getState().pushEvent({
        id: evId,
        cursor: lastEventId || undefined,
        type: evtType,
        task_id: taskId || null,
        actor: typeof data.actor === 'string' ? data.actor : null,
        summary: String(data.summary || data.message || evtType),
        at,
      });
    }

    if (evtType === 'worktree.changed') {
      if (taskId) scheduleDiffInvalidate(taskId);
      queryClient.invalidateQueries({ queryKey: ['v5-worktree-preflight'] });
      queryClient.invalidateQueries({ queryKey: ['v4-collisions'] });
      return; // NEVER invalidate /api/overview on live fs.watch bursts
    }

    if (evtType.startsWith('worktree.') || evtType.startsWith('comment.') || evtType.includes('worktree')) {
      if (taskId) scheduleDiffInvalidate(taskId);
      scheduleGraphInvalidate();
      scheduleStructuralInvalidate();
      return;
    }

    if (
      evtType.startsWith('v6.')
      || evtType.startsWith('governance.')
      || evtType.startsWith('escalation.')
      || evtType.startsWith('fleet.')
      || evtType.startsWith('arena.')
      || evtType.startsWith('routine.')
      || evtType.startsWith('warroom.')
    ) {
      queryClient.invalidateQueries({ queryKey: ['v6-governance'] });
      queryClient.invalidateQueries({ queryKey: ['v6-escalations'] });
      queryClient.invalidateQueries({ queryKey: ['v6-fleet'] });
      queryClient.invalidateQueries({ queryKey: ['v6-arena'] });
      queryClient.invalidateQueries({ queryKey: ['v6-war-rooms'] });
      queryClient.invalidateQueries({ queryKey: ['v6-routines'] });
    }

    if (
      evtType.startsWith('task.')
      || evtType.startsWith('handoff.')
      || evtType.startsWith('approval.')
      || evtType.startsWith('room.')
      || evtType.startsWith('steering.')
      || evtType.startsWith('member.')
    ) {
      scheduleStructuralInvalidate();
      scheduleGraphInvalidate();
    }
  };

  let bc: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel('collabhub-sse-v6');
      bc.onmessage = (ev) => {
        if (closed || !ev?.data || typeof ev.data !== 'object') return;
        const msg = ev.data as { payload?: Record<string, unknown>; lastId?: string };
        if (msg.payload) applyFrame(msg.payload, String(msg.lastId || ''));
      };
    }
  } catch { /* BroadcastChannel optional */ }

  const flushBufferedFrames = () => {
    if (hydrated) return;
    hydrated = true;
    const queued = pendingFrames;
    pendingFrames = [];
    for (const item of queued) {
      applyFrame(item.payload, item.lastEventId);
    }
  };

  store.setSseStatus('connecting');
  const es = new EventSource('/api/events/stream');

  // Fallback timer so older test streams lacking `hello` still flush cleanly within 800ms.
  const helloFallback = setTimeout(() => {
    if (!closed && !hydrated) {
      flushBufferedFrames();
      useWorkbenchStore.getState().markHelloReceived(useWorkbenchStore.getState().sseCursor);
    }
  }, 800);

  es.onopen = () => {
    if (closed) return;
    useWorkbenchStore.getState().setSseStatus('live');
  };

  es.onmessage = (msg) => {
    if (closed || !msg?.data) return;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(msg.data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!parsed) return;
    const lastId = msg.lastEventId || '';
    if (parsed.type === 'hello') {
      clearTimeout(helloFallback);
      const cursor = typeof parsed.cursor === 'string' ? parsed.cursor : (lastId || 'e0-l0');
      useWorkbenchStore.getState().markHelloReceived(cursor);
      flushBufferedFrames();
      return;
    }
    if (!hydrated) {
      pendingFrames.push({ payload: parsed, lastEventId: lastId });
      return;
    }
    applyFrame(parsed, lastId);
    try { bc?.postMessage({ payload: parsed, lastId }); } catch { /* ignore cross-tab broadcast errors */ }
  };

  es.onerror = () => {
    if (closed) return;
    useWorkbenchStore.getState().setSseStatus('reconnecting');
  };

  return () => {
    closed = true;
    clearTimeout(helloFallback);
    if (structuralTimer) clearTimeout(structuralTimer);
    if (graphTimer) clearTimeout(graphTimer);
    for (const timer of diffTimers.values()) clearTimeout(timer);
    diffTimers.clear();
    for (const timer of stepTimers.values()) clearTimeout(timer);
    stepTimers.clear();
    try { bc?.close(); } catch { /* ignore */ }
    es.close();
  };
}
