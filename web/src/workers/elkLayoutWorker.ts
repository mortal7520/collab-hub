// Unmodified upstream elkjs runs strictly inside this isolated Vite Web Worker chunk (EPL-2.0 isolation).
import ELK from 'elkjs/lib/elk.bundled.js';

interface ElkChildInput {
  id: string;
  width: number;
  height: number;
}

interface ElkEdgeInput {
  id: string;
  source: string;
  target: string;
}

interface LayoutRequest {
  requestId: number;
  direction?: 'RIGHT' | 'DOWN';
  nodes: ElkChildInput[];
  edges: ElkEdgeInput[];
  pinnedNodes?: Record<string, { x: number; y: number }>;
}

const elk = new ELK();

self.onmessage = async (event: MessageEvent<LayoutRequest>) => {
  const { requestId, direction = 'RIGHT', nodes = [], edges = [], pinnedNodes = {} } = event.data || {};
  const t0 = performance.now();
  try {
    const validIds = new Set(nodes.map((n) => n.id));
    const filteredEdges = edges
      .filter((e) => e.source !== e.target && validIds.has(e.source) && validIds.has(e.target))
      .map((e) => ({
        id: e.id,
        sources: [e.source],
        targets: [e.target],
      }));

    const graph = {
      id: 'collabhub-root',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': direction,
        'elk.layered.spacing.nodeNodeBetweenLayers': '78',
        'elk.spacing.nodeNode': '34',
        'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      },
      children: nodes.map((n) => ({
        id: n.id,
        width: Math.max(140, n.width || 220),
        height: Math.max(56, n.height || 84),
      })),
      edges: filteredEdges,
    };

    const result = await elk.layout(graph);
    const positions: Record<string, { x: number; y: number }> = {};
    for (const child of result.children || []) {
      const pinned = pinnedNodes[child.id];
      if (pinned && Number.isFinite(pinned.x) && Number.isFinite(pinned.y)) {
        positions[child.id] = { x: pinned.x, y: pinned.y };
      } else {
        positions[child.id] = {
          x: Math.round(Number(child.x || 0)),
          y: Math.round(Number(child.y || 0)),
        };
      }
    }

    self.postMessage({
      requestId,
      positions,
      durationMs: Math.round(performance.now() - t0),
    });
  } catch (err) {
    self.postMessage({
      requestId,
      error: String((err as Error)?.message || err),
      positions: {},
      durationMs: Math.round(performance.now() - t0),
    });
  }
};
