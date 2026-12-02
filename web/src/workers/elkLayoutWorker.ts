// CollabHub v6.0 — MIT @dagrejs/dagre Web Worker layout engine (replaces 1.44 MiB EPL-2.0 elkjs).
// Hard architectural guardrail: ALWAYS `compound: false` to avoid upstream dagre#238 compound-edge bug.
import dagre from '@dagrejs/dagre';

interface LayoutNodeInput {
  id: string;
  width: number;
  height: number;
}

interface LayoutEdgeInput {
  id: string;
  source: string;
  target: string;
}

interface LayoutRequest {
  requestId: number;
  direction?: 'RIGHT' | 'DOWN';
  nodes: LayoutNodeInput[];
  edges: LayoutEdgeInput[];
  pinnedNodes?: Record<string, { x: number; y: number }>;
}

self.onmessage = (event: MessageEvent<LayoutRequest>) => {
  const { requestId, direction = 'RIGHT', nodes = [], edges = [], pinnedNodes = {} } = event.data || {};
  const t0 = performance.now();
  try {
    const g = new dagre.graphlib.Graph({ compound: false, directed: true, multigraph: false });
    g.setGraph({
      rankdir: direction === 'DOWN' ? 'TB' : 'LR',
      nodesep: 34,
      ranksep: 78,
      marginx: 24,
      marginy: 24,
    });
    g.setDefaultEdgeLabel(() => ({}));

    const validIds = new Set<string>();
    const dims = new Map<string, { w: number; h: number }>();
    for (const n of nodes) {
      if (!n?.id || validIds.has(n.id)) continue;
      validIds.add(n.id);
      const w = Math.max(140, Number(n.width) || 220);
      const h = Math.max(56, Number(n.height) || 84);
      dims.set(n.id, { w, h });
      g.setNode(n.id, { width: w, height: h });
    }

    const seenPairs = new Set<string>();
    for (const e of edges) {
      if (!e?.source || !e?.target || e.source === e.target) continue;
      if (!validIds.has(e.source) || !validIds.has(e.target)) continue;
      const pairKey = `${e.source}->${e.target}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      g.setEdge(e.source, e.target);
    }

    dagre.layout(g);

    const positions: Record<string, { x: number; y: number }> = {};
    for (const id of validIds) {
      const pinned = pinnedNodes[id];
      if (pinned && Number.isFinite(pinned.x) && Number.isFinite(pinned.y)) {
        positions[id] = { x: pinned.x, y: pinned.y };
        continue;
      }
      const placed = g.node(id);
      const d = dims.get(id) || { w: 220, h: 84 };
      positions[id] = {
        x: Math.round(Number(placed?.x ?? 0) - d.w / 2),
        y: Math.round(Number(placed?.y ?? 0) - d.h / 2),
      };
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
