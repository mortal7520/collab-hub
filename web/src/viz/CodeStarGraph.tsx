import { useEffect, useRef } from 'react';
import { Graph } from '@antv/g6';

export interface GraphAssetNode {
  asset_id: string;
  name: string;
  ref_path?: string;
  pagerank?: number;
  kind?: string;
}

export interface GraphAssetEdge {
  from_asset_id: string;
  to_asset_id: string;
  relation?: string;
}

interface CodeStarGraphProps {
  assets: GraphAssetNode[];
  edges: GraphAssetEdge[];
  collisionPaths?: string[];
  layoutType: 'd3-force' | 'dagre' | 'radial';
  theme: 'dark' | 'light';
  onSelectAsset?: (assetId: string) => void;
}

export default function CodeStarGraph({
  assets,
  edges,
  collisionPaths = [],
  layoutType,
  theme,
  onSelectAsset,
}: CodeStarGraphProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const graphRef = useRef<Graph | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const collisionSet = new Set(collisionPaths.map((p) => p.toLowerCase()));
    const validIds = new Set(assets.map((a) => a.asset_id));

    const nodes = assets.slice(0, 80).map((a) => {
      const rp = String(a.ref_path || a.name || '').toLowerCase();
      const isHotCollision = collisionSet.has(rp);
      const pr = Number(a.pagerank ?? 0.35);
      const size = Math.round(22 + Math.min(1, pr) * 20);
      return {
        id: a.asset_id,
        data: { label: a.name, pagerank: pr, collision: isHotCollision },
        style: {
          size,
          labelText: a.name,
          labelFill: theme === 'dark' ? '#e4e4e7' : '#18181b',
          labelFontSize: 11,
          fill: isHotCollision
            ? '#ef4444'
            : (pr > 0.75 ? '#10b981' : (theme === 'dark' ? '#27272a' : '#e4e4e7')),
          stroke: isHotCollision ? '#fca5a5' : (theme === 'dark' ? '#52525b' : '#71717a'),
          lineWidth: isHotCollision ? 3 : 1.5,
        },
      };
    });

    const gEdges = edges
      .filter((e) => validIds.has(e.from_asset_id) && validIds.has(e.to_asset_id))
      .slice(0, 160)
      .map((e, i) => ({
        id: `e_${i}`,
        source: e.from_asset_id,
        target: e.to_asset_id,
        data: { relation: e.relation || 'depends_on' },
        style: {
          stroke: theme === 'dark' ? 'rgba(255,255,255,0.22)' : 'rgba(9,9,11,0.2)',
          endArrow: true,
        },
      }));

    el.innerHTML = '';
    const graph = new Graph({
      container: el,
      autoFit: 'view',
      padding: [40, 40, 40, 40],
      animation: false,
      data: { nodes, edges: gEdges },
      layout: layoutType === 'dagre'
        ? { type: 'dagre', rankdir: 'LR', nodesep: 32, ranksep: 64 }
        : layoutType === 'radial'
          ? { type: 'radial', unitRadius: 90, preventOverlap: true }
          : { type: 'd3-force', manyBody: { strength: -180 }, link: { distance: 95 } },
      behaviors: ['drag-canvas', 'zoom-canvas', 'drag-element', 'click-select'],
    });
    graphRef.current = graph;
    graph.on('node:click', (ev: unknown) => {
      const id = (ev as { target?: { id?: string } })?.target?.id;
      if (id && onSelectAsset) onSelectAsset(String(id));
    });
    graph.render().catch(() => {});

    return () => {
      try { graph.destroy(); } catch {}
      graphRef.current = null;
    };
  }, [assets, edges, collisionPaths, layoutType, theme, onSelectAsset]);

  return (
    <div
      ref={containerRef}
      className="h-[460px] w-full rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] overflow-hidden"
    />
  );
}
