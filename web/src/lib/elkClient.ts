export interface ElkNodeLayoutInput { id: string; width: number; height: number }
export interface ElkEdgeLayoutInput { id: string; source: string; target: string }
export type PointMap = Record<string, { x: number; y: number }>;
export interface ElkLayoutResult { positions: PointMap; source: 'worker' | 'fallback'; durationMs: number }

interface PendingEntry { resolve: (res: ElkLayoutResult) => void; timer: ReturnType<typeof setTimeout> }
interface WorkerReply { requestId: number; positions?: PointMap; durationMs?: number }

let workerSingleton: Worker | null = null;
let seq = 0;
const pendingRequests = new Map<number, PendingEntry>();

function fallbackGridPositions(nodes: ElkNodeLayoutInput[], direction: 'RIGHT' | 'DOWN', pinnedNodes: PointMap): PointMap {
  const positions: PointMap = {};
  const cols = direction === 'RIGHT' ? 4 : 3;
  nodes.forEach((n, idx) => {
    const pinned = pinnedNodes[n.id];
    positions[n.id] =
      pinned && Number.isFinite(pinned.x) && Number.isFinite(pinned.y)
        ? { x: pinned.x, y: pinned.y }
        : { x: 40 + (idx % cols) * 280, y: 40 + Math.floor(idx / cols) * 124 };
  });
  return positions;
}

function getOrCreateWorker(): Worker | null {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return null;
  if (workerSingleton) return workerSingleton;
  try {
    const w = new Worker(new URL('../workers/elkLayoutWorker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (event: MessageEvent<WorkerReply>) => {
      const payload = event.data;
      const entry = pendingRequests.get(payload?.requestId);
      if (!entry) return;
      clearTimeout(entry.timer);
      pendingRequests.delete(payload.requestId);
      entry.resolve({ positions: payload.positions || {}, source: 'worker', durationMs: Number(payload.durationMs || 0) });
    };
    w.onerror = () => {
      workerSingleton = null;
    };
    workerSingleton = w;
    return w;
  } catch {
    return null;
  }
}

export function computeElkLayout({ nodes, edges, direction = 'RIGHT', pinnedNodes = {}, compact = false }: {
  nodes: ElkNodeLayoutInput[];
  edges: ElkEdgeLayoutInput[];
  direction?: 'RIGHT' | 'DOWN';
  compact?: boolean;
  pinnedNodes?: PointMap;
}): Promise<ElkLayoutResult> {
  if (nodes.length === 0) return Promise.resolve({ positions: {}, source: 'worker', durationMs: 0 });
  const worker = getOrCreateWorker();
  if (!worker) return Promise.resolve({ positions: fallbackGridPositions(nodes, direction, pinnedNodes), source: 'fallback', durationMs: 0 });
  return new Promise((resolve) => {
    const requestId = ++seq;
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      resolve({ positions: fallbackGridPositions(nodes, direction, pinnedNodes), source: 'fallback', durationMs: 1800 });
    }, 1800);
    pendingRequests.set(requestId, { resolve, timer });
    worker.postMessage({ requestId, direction, nodes, edges, pinnedNodes, compact });
  });
}
