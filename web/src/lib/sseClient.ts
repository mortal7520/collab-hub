import type { QueryClient } from '@tanstack/react-query';
import { isStaticDemoMode, seedInitialDemoWorkbenchStore } from './api';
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

type LeaderBusMessage =
  | { kind: 'ping'; from: string }
  | { kind: 'claim'; leaderId: string; ts: number }
  | { kind: 'heartbeat'; leaderId: string; status: string; cursor: string; ts: number }
  | { kind: 'resign'; leaderId: string }
  | { kind: 'hello'; leaderId: string; cursor: string }
  | { kind: 'frame'; leaderId: string; payload: Record<string, unknown>; lastId: string };

const CHANNEL_NAME = 'collabhub-sse-v6';
const ELECTION_WINDOW_MS = 120;
const HEARTBEAT_INTERVAL_MS = 2000;
const LEADER_TIMEOUT_MS = 5500;

/**
 * Single-leader BroadcastChannel + frame-buffer SSE hydration client.
 * Elects one leader tab to hold the sole EventSource('/api/events/stream') and
 * relays live frames to follower tabs (preventing N*EventSource and N*applyFrame
 * duplication), buffers frames until server `hello` cursor arrives, and writes
 * `task.log` frames directly into Zustand ring buffers (0 /api/overview refetches).
 */
export function startWorkbenchSse(queryClient: QueryClient): () => void {
  attachWorkbenchDebugApi();

  if (isStaticDemoMode()) {
    seedInitialDemoWorkbenchStore();
    return () => {};
  }

  const tabId = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let closed = false;
  let hydrated = false;
  let isLeader = false;
  let currentLeaderId: string | null = null;
  let es: EventSource | null = null;
  let helloFallback: ReturnType<typeof setTimeout> | null = null;
  let electionTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let leaderWatchdog: ReturnType<typeof setTimeout> | null = null;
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

  const flushBufferedFrames = () => {
    if (hydrated) return;
    hydrated = true;
    const queued = pendingFrames;
    pendingFrames = [];
    for (const item of queued) {
      applyFrame(item.payload, item.lastEventId);
    }
  };

  let bc: BroadcastChannel | null = null;
  const postBus = (msg: LeaderBusMessage) => {
    try {
      bc?.postMessage(msg);
    } catch {
      /* BroadcastChannel unavailable or closed */
    }
  };

  const sendHeartbeat = () => {
    if (!isLeader || closed) return;
    const s = useWorkbenchStore.getState();
    postBus({
      kind: 'heartbeat',
      leaderId: tabId,
      status: s.sseStatus,
      cursor: s.sseCursor,
      ts: Date.now(),
    });
  };

  const closeEventSource = () => {
    if (helloFallback) {
      clearTimeout(helloFallback);
      helloFallback = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (es) {
      es.close();
      es = null;
    }
  };

  const resetLeaderWatchdog = () => {
    if (leaderWatchdog) clearTimeout(leaderWatchdog);
    if (closed || isLeader) return;
    leaderWatchdog = setTimeout(() => {
      if (closed || isLeader) return;
      currentLeaderId = null;
      claimLeadership();
    }, LEADER_TIMEOUT_MS);
  };

  const stepDownToFollower = (leaderId: string) => {
    if (isLeader) {
      isLeader = false;
      closeEventSource();
    }
    currentLeaderId = leaderId;
    if (electionTimer) {
      clearTimeout(electionTimer);
      electionTimer = null;
    }
    resetLeaderWatchdog();
  };

  const openLeaderEventSource = () => {
    if (closed || es) return;
    useWorkbenchStore.getState().setSseStatus('connecting');
    const source = new EventSource('/api/events/stream');
    es = source;

    // Fallback timer so older test streams lacking `hello` still flush cleanly within 800ms.
    helloFallback = setTimeout(() => {
      if (!closed && isLeader && !hydrated) {
        flushBufferedFrames();
        const cursor = useWorkbenchStore.getState().sseCursor;
        useWorkbenchStore.getState().markHelloReceived(cursor);
        postBus({ kind: 'hello', leaderId: tabId, cursor });
      }
    }, 800);

    source.onopen = () => {
      if (closed || !isLeader) return;
      useWorkbenchStore.getState().setSseStatus('live');
      sendHeartbeat();
    };

    source.onmessage = (msg) => {
      if (closed || !isLeader || !msg?.data) return;
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(msg.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!parsed) return;
      const lastId = msg.lastEventId || '';
      if (parsed.type === 'hello') {
        if (helloFallback) {
          clearTimeout(helloFallback);
          helloFallback = null;
        }
        const cursor = typeof parsed.cursor === 'string' ? parsed.cursor : (lastId || 'e0-l0');
        useWorkbenchStore.getState().markHelloReceived(cursor);
        flushBufferedFrames();
        postBus({ kind: 'hello', leaderId: tabId, cursor });
        return;
      }
      if (!hydrated) {
        pendingFrames.push({ payload: parsed, lastEventId: lastId });
        return;
      }
      applyFrame(parsed, lastId);
      postBus({ kind: 'frame', leaderId: tabId, payload: parsed, lastId });
    };

    source.onerror = () => {
      if (closed || !isLeader) return;
      useWorkbenchStore.getState().setSseStatus('reconnecting');
      sendHeartbeat();
    };
  };

  function claimLeadership() {
    if (closed || isLeader) return;
    isLeader = true;
    currentLeaderId = tabId;
    if (leaderWatchdog) {
      clearTimeout(leaderWatchdog);
      leaderWatchdog = null;
    }
    postBus({ kind: 'claim', leaderId: tabId, ts: Date.now() });
    openLeaderEventSource();
    sendHeartbeat();
    heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
  }

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel(CHANNEL_NAME);
      bc.onmessage = (ev: MessageEvent<LeaderBusMessage>) => {
        if (closed || !ev?.data || typeof ev.data !== 'object') return;
        const msg = ev.data;
        if (msg.kind === 'ping') {
          if (isLeader) sendHeartbeat();
          return;
        }
        if (msg.kind === 'claim') {
          if (msg.leaderId === tabId) return;
          if (!isLeader || msg.leaderId < tabId) {
            stepDownToFollower(msg.leaderId);
          } else {
            sendHeartbeat();
          }
          return;
        }
        if (msg.kind === 'heartbeat') {
          if (msg.leaderId === tabId) return;
          if (!isLeader || msg.leaderId < tabId) {
            stepDownToFollower(msg.leaderId);
            const store = useWorkbenchStore.getState();
            if (msg.status === 'live') {
              hydrated = true;
              store.markHelloReceived(msg.cursor);
            } else if (msg.status === 'reconnecting' || msg.status === 'connecting') {
              store.setSseStatus(msg.status);
            }
          }
          return;
        }
        if (msg.kind === 'resign') {
          if (msg.leaderId === currentLeaderId && !isLeader) {
            currentLeaderId = null;
            if (leaderWatchdog) clearTimeout(leaderWatchdog);
            // Tiny deterministic jitter avoids simultaneous thundering herd across many follower tabs
            electionTimer = setTimeout(() => {
              if (!closed && !currentLeaderId) claimLeadership();
            }, 40 + (Math.random() * 80));
          }
          return;
        }
        if (msg.kind === 'hello') {
          if (!isLeader) {
            stepDownToFollower(msg.leaderId);
            useWorkbenchStore.getState().markHelloReceived(msg.cursor);
            flushBufferedFrames();
          }
          return;
        }
        if (msg.kind === 'frame') {
          // Only followers consume broadcast frames so leader never applies a frame twice.
          if (!isLeader && msg.payload) {
            resetLeaderWatchdog();
            hydrated = true;
            applyFrame(msg.payload, String(msg.lastId || ''));
          }
        }
      };
    }
  } catch {
    bc = null;
  }

  const handleBeforeUnload = () => {
    if (isLeader) {
      postBus({ kind: 'resign', leaderId: tabId });
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', handleBeforeUnload);
  }

  useWorkbenchStore.getState().setSseStatus('connecting');
  if (bc) {
    postBus({ kind: 'ping', from: tabId });
    electionTimer = setTimeout(() => {
      electionTimer = null;
      if (!closed && !currentLeaderId) {
        claimLeadership();
      }
    }, ELECTION_WINDOW_MS);
  } else {
    claimLeadership();
  }

  return () => {
    closed = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    }
    if (electionTimer) clearTimeout(electionTimer);
    if (leaderWatchdog) clearTimeout(leaderWatchdog);
    if (structuralTimer) clearTimeout(structuralTimer);
    if (graphTimer) clearTimeout(graphTimer);
    for (const timer of diffTimers.values()) clearTimeout(timer);
    diffTimers.clear();
    for (const timer of stepTimers.values()) clearTimeout(timer);
    stepTimers.clear();
    if (isLeader) {
      postBus({ kind: 'resign', leaderId: tabId });
      isLeader = false;
    }
    closeEventSource();
    try {
      bc?.close();
    } catch {
      /* ignore */
    }
  };
}
