export interface ElkNodeLayoutInput {
  id: string;
  width: number;
  height: number;
}

export interface ElkEdgeLayoutInput {
  id: string;
  source: string;
  target: string;
}

export interface ElkLayoutResult {
  positions: Record<string, { x: number; y: number }>;
  source: 'worker' | 'fallback';
  durationMs: number;
}

let workerSingleton: Worker | null = null;
let seq = 0;

const pendingRequests = new Map<
  number,
  {
    resolve: (res: ElkLayoutResult) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

function fallbackGridPositions(
  nodes: ElkNodeLayoutInput[],
  direction: 'RIGHT' | 'DOWN',
  pinnedNodes: Record<string, { x: number; y: number }>,
): Record<string, { x: number; y: number }> {
  const positions: Record<string, { x: number; y: number }> = {};
  const cols = direction === 'RIGHT' ? 4 : 3;
  nodes.forEach((n, idx) => {
    const pinned = pinnedNodes[n.id];
    if (pinned && Number.isFinite(pinned.x) && Number.isFinite(pinned.y)) {
      positions[n.id] = { x: pinned.x, y: pinned.y };
      return;
    }
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    positions[n.id] = { x: 40 + col * 280, y: 40 + row * 124 };
  });
  return positions;
}

function getOrCreateWorker(): Worker | null {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return null;
  if (workerSingleton) return workerSingleton;
  try {
    const w = new Worker(new URL('../workers/elkLayoutWorker.ts', import.meta.url), {
      type: 'module',
    });
    w.onmessage = (event: MessageEvent<{ requestId: number; positions?: Record<string, { x: number; y: number }>; durationMs?: number }>) => {
      const payload = event.data;
      const entry = pendingRequests.get(payload?.requestId);
      if (!entry) return;
      clearTimeout(entry.timer);
      pendingRequests.delete(payload.requestId);
      entry.resolve({
        positions: payload.positions || {},
        source: 'worker',
        durationMs: Number(payload.durationMs || 0),
      });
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

export function computeElkLayout({
  nodes,
  edges,
  direction = 'RIGHT',
  pinnedNodes = {},
}: {
  nodes: ElkNodeLayoutInput[];
  edges: ElkEdgeLayoutInput[];
  direction?: 'RIGHT' | 'DOWN';
  pinnedNodes?: Record<string, { x: number; y: number }>;
}): Promise<ElkLayoutResult> {
  if (nodes.length === 0) {
    return Promise.resolve({ positions: {}, source: 'worker', durationMs: 0 });
  }
  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.resolve({
      positions: fallbackGridPositions(nodes, direction, pinnedNodes),
      source: 'fallback',
      durationMs: 0,
    });
  }

  return new Promise((resolve) => {
    const requestId = ++seq;
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      resolve({
        positions: fallbackGridPositions(nodes, direction, pinnedNodes),
        source: 'fallback',
        durationMs: 1800,
      });
    }, 1800);

    pendingRequests.set(requestId, { resolve, timer });
    worker.postMessage({
      requestId,
      direction,
      nodes,
      edges,
      pinnedNodes,
    });
  });
}
