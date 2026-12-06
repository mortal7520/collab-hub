import type { QueryClient } from '@tanstack/react-query';
import { isStaticDemoMode, seedInitialDemoWorkbenchStore } from './api';
import { normalizeTaskLog, taskLogsFor } from './taskLogFeed';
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
  interface Window { __COLLABHUB_DEBUG__?: WorkbenchDebugApi }
}

export function attachWorkbenchDebugApi() {
  if (typeof window === 'undefined') return;
  const s = () => useWorkbenchStore.getState();
  window.__COLLABHUB_DEBUG__ = {
    getOverviewFetchCount: () => s().overviewHttpFetchCount,
    getOverviewInvalidationCount: () => s().overviewInvalidationCount,
    getSseCursor: () => s().sseCursor,
    getSseStatus: () => s().sseStatus,
    getLogCount: (taskId: string) => taskLogsFor(s().logsByTask, taskId).length,
    isHydrated: () => s().hydratedAfterHello,
  };
}

type BusMsg =
  | { kind: 'ping'; from: string }
  | { kind: 'claim'; leaderId: string; ts: number }
  | { kind: 'heartbeat'; leaderId: string; status: string; cursor: string; ts: number }
  | { kind: 'resign'; leaderId: string }
  | { kind: 'hello'; leaderId: string; cursor: string }
  | { kind: 'frame'; leaderId: string; payload: Record<string, unknown>; lastId: string };

const V6_PREFIXES = ['v6.', 'governance.', 'escalation.', 'fleet.', 'arena.', 'routine.', 'warroom.'];
const V6_KEYS = ['v6-governance', 'v6-escalations', 'v6-fleet', 'v6-arena', 'v6-war-rooms', 'v6-routines'];
const STRUCTURAL_PREFIXES = ['task.', 'handoff.', 'approval.', 'room.', 'steering.', 'member.'];

export function startWorkbenchSse(queryClient: QueryClient): () => void {
  attachWorkbenchDebugApi();
  if (isStaticDemoMode()) {
    seedInitialDemoWorkbenchStore();
    return () => {};
  }

  const tabId = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let closed = false, hydrated = false, isLeader = false;
  let leaderId: string | null = null;
  let es: EventSource | null = null;
  let pending: Array<{ payload: Record<string, unknown>; lastEventId: string }> = [];
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let hbTimer: ReturnType<typeof setInterval> | null = null;

  const setTimer = (key: string, ms: number, fn: () => void, dedupe = false) => {
    if (dedupe && timers.has(key)) return;
    clearTimer(key);
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      if (!closed) fn();
    }, ms));
  };
  const clearTimer = (key: string) => {
    const t = timers.get(key);
    if (t) clearTimeout(t);
    timers.delete(key);
  };
  const invalidate = (keys: string[], suffix?: string) => keys.forEach((k) => queryClient.invalidateQueries({ queryKey: suffix ? [k, suffix] : [k] }));
  const scheduleStructural = () =>
    setTimer('structural', 120, () => {
      useWorkbenchStore.getState().bumpOverviewInvalidation();
      invalidate(['overview', 'v4-review-inbox']);
    }, true);
  const scheduleGraph = () => setTimer('graph', 150, () => invalidate(['v5-topology', 'v4-collisions']), true);
  const scheduleDiff = (taskId: string) => {
    if (!taskId) return;
    setTimer(`diff:${taskId}`, 120, () => invalidate(['v5-worktree-diff', 'worktree-comments', 'v5-worktree-file-diff'], taskId), true);
  };

  const applyFrame = (data: Record<string, unknown>, lastEventId: string) => {
    const evtType = String(data.type || data.event_type || '');
    const taskId = typeof data.task_id === 'string' ? data.task_id : '';
    const at = String(data.at || data.created_at || new Date().toISOString());

    if (evtType === 'task.log') {
      useWorkbenchStore.getState().pushTaskLog(normalizeTaskLog(taskId || 'global', data));
      if (taskId) setTimer(`step:${taskId}`, 350, () => invalidate(['v5-task-steps'], taskId), true);
      return;
    }
    if (evtType === 'sync.reset') {
      scheduleStructural();
      scheduleGraph();
      invalidate(['task-logs']);
      return;
    }
    if (evtType && evtType !== 'heartbeat' && evtType !== 'hello') {
      useWorkbenchStore.getState().pushEvent({
        id: data.id != null ? `ev:${data.id}` : `ev:${evtType}:${taskId}:${at}`,
        cursor: lastEventId || undefined,
        type: evtType,
        task_id: taskId || null,
        actor: typeof data.actor === 'string' ? data.actor : null,
        summary: String(data.summary || data.message || evtType),
        at,
      });
    }
    if (evtType === 'worktree.changed') {
      scheduleDiff(taskId);
      invalidate(['v5-worktree-preflight', 'v4-collisions']);
      return;
    }
    if (evtType.startsWith('worktree.') || evtType.startsWith('comment.') || evtType.includes('worktree')) {
      scheduleDiff(taskId);
      scheduleGraph();
      scheduleStructural();
      return;
    }
    if (V6_PREFIXES.some((p) => evtType.startsWith(p))) invalidate(V6_KEYS);
    if (STRUCTURAL_PREFIXES.some((p) => evtType.startsWith(p))) {
      scheduleStructural();
      scheduleGraph();
    }
  };

  const flushBuffered = () => {
    if (hydrated) return;
    hydrated = true;
    const queued = pending;
    pending = [];
    for (const f of queued) applyFrame(f.payload, f.lastEventId);
  };

  let bc: BroadcastChannel | null = null;
  const postBus = (msg: BusMsg) => {
    try {
      bc?.postMessage(msg);
    } catch { /* closed */ }
  };
  const sendHeartbeat = () => {
    if (!isLeader || closed) return;
    const s = useWorkbenchStore.getState();
    postBus({ kind: 'heartbeat', leaderId: tabId, status: s.sseStatus, cursor: s.sseCursor, ts: Date.now() });
  };
  const closeEs = () => {
    clearTimer('hello');
    if (hbTimer) clearInterval(hbTimer);
    hbTimer = null;
    es?.close();
    es = null;
  };
  const resetWatchdog = () => {
    clearTimer('watchdog');
    if (!closed && !isLeader) {
      setTimer('watchdog', 5500, () => {
        if (isLeader) return;
        leaderId = null;
        claimLeadership();
      });
    }
  };
  const becomeFollower = (nextLeader: string) => {
    if (isLeader) {
      isLeader = false;
      closeEs();
    }
    leaderId = nextLeader;
    clearTimer('election');
    resetWatchdog();
  };

  const openLeaderEs = () => {
    if (closed || es) return;
    useWorkbenchStore.getState().setSseStatus('connecting');
    const source = new EventSource('/api/events/stream');
    es = source;
    setTimer('hello', 800, () => {
      if (isLeader && !hydrated) {
        flushBuffered();
        const cursor = useWorkbenchStore.getState().sseCursor;
        useWorkbenchStore.getState().markHelloReceived(cursor);
        postBus({ kind: 'hello', leaderId: tabId, cursor });
      }
    });
    const setLeaderStatus = (next: 'live' | 'reconnecting') => {
      if (closed || !isLeader) return;
      useWorkbenchStore.getState().setSseStatus(next);
      sendHeartbeat();
    };
    source.onopen = () => setLeaderStatus('live');
    source.onerror = () => setLeaderStatus('reconnecting');
    source.onmessage = (msg) => {
      if (closed || !isLeader || !msg?.data) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(msg.data) as Record<string, unknown>;
      } catch {
        return;
      }
      const lastId = msg.lastEventId || '';
      if (parsed.type === 'hello') {
        clearTimer('hello');
        const cursor = typeof parsed.cursor === 'string' ? parsed.cursor : (lastId || 'e0-l0');
        useWorkbenchStore.getState().markHelloReceived(cursor);
        flushBuffered();
        postBus({ kind: 'hello', leaderId: tabId, cursor });
        return;
      }
      if (!hydrated) {
        pending.push({ payload: parsed, lastEventId: lastId });
        return;
      }
      applyFrame(parsed, lastId);
      postBus({ kind: 'frame', leaderId: tabId, payload: parsed, lastId });
    };
  };

  function claimLeadership() {
    if (closed || isLeader) return;
    isLeader = true;
    leaderId = tabId;
    clearTimer('watchdog');
    postBus({ kind: 'claim', leaderId: tabId, ts: Date.now() });
    openLeaderEs();
    sendHeartbeat();
    hbTimer = setInterval(sendHeartbeat, 2000);
  }

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel('collabhub-sse-v6');
      bc.onmessage = (ev: MessageEvent<BusMsg>) => {
        const msg = ev?.data;
        if (closed || !msg || typeof msg !== 'object') return;
        if (msg.kind === 'ping') { if (isLeader) sendHeartbeat(); }
        else if (msg.kind === 'claim' && msg.leaderId !== tabId) {
          if (!isLeader || msg.leaderId < tabId) becomeFollower(msg.leaderId);
          else sendHeartbeat();
        } else if (msg.kind === 'heartbeat' && msg.leaderId !== tabId && (!isLeader || msg.leaderId < tabId)) {
          becomeFollower(msg.leaderId);
          const st = useWorkbenchStore.getState();
          if (msg.status === 'live') {
            hydrated = true;
            st.markHelloReceived(msg.cursor);
          } else if (msg.status === 'reconnecting' || msg.status === 'connecting') {
            st.setSseStatus(msg.status);
          }
        } else if (msg.kind === 'resign' && msg.leaderId === leaderId && !isLeader) {
          leaderId = null;
          clearTimer('watchdog');
          setTimer('election', 40 + Math.random() * 80, () => !leaderId && claimLeadership());
        } else if (msg.kind === 'hello' && !isLeader) {
          becomeFollower(msg.leaderId);
          useWorkbenchStore.getState().markHelloReceived(msg.cursor);
          flushBuffered();
        } else if (msg.kind === 'frame' && !isLeader && msg.payload) {
          resetWatchdog();
          hydrated = true;
          applyFrame(msg.payload, String(msg.lastId || ''));
        }
      };
    }
  } catch { bc = null; }

  const onUnload = () => isLeader && postBus({ kind: 'resign', leaderId: tabId });
  if (typeof window !== 'undefined') window.addEventListener('beforeunload', onUnload);

  useWorkbenchStore.getState().setSseStatus('connecting');
  if (bc) {
    postBus({ kind: 'ping', from: tabId });
    setTimer('election', 120, () => !leaderId && claimLeadership());
  } else claimLeadership();

  return () => {
    closed = true;
    if (typeof window !== 'undefined') window.removeEventListener('beforeunload', onUnload);
    timers.forEach((t) => clearTimeout(t));
    timers.clear();
    if (isLeader) {
      postBus({ kind: 'resign', leaderId: tabId });
      isLeader = false;
    }
    closeEs();
    try { bc?.close(); } catch { /* ignore */ }
  };
}
