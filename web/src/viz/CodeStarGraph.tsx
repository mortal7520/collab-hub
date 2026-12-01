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
  layoutType: 'dagre' | 'd3-force' | 'radial';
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

    const isDark = theme === 'dark';
    const cardBg = isDark ? '#161b26' : '#ffffff';
    const coreBg = isDark ? '#0f2334' : '#f0f9ff';
    const errBg = isDark ? '#34161e' : '#fff1f2';
    const labelColor = isDark ? '#f1f5f9' : '#0f172a';
    const borderIdle = isDark ? '#2a3346' : '#cbd5e1';
    const accent = isDark ? '#38bdf8' : '#0ea5e9';
    const errStroke = isDark ? '#fb7185' : '#e11d48';
    const edgeColor = isDark ? 'rgba(241,245,249,0.24)' : 'rgba(15,23,42,0.22)';

    const nodes = assets.slice(0, 72).map((a) => {
      const rp = String(a.ref_path || a.name || '').toLowerCase();
      const isHotCollision = collisionSet.has(rp);
      const pr = Number(a.pagerank ?? 0.35);
      const isCore = pr > 0.72;
      const shortName = String(a.name || a.asset_id).slice(0, 22);
      return {
        id: a.asset_id,
        type: 'rect',
        data: { label: shortName, pagerank: pr, collision: isHotCollision },
        style: {
          size: [Math.max(132, Math.min(200, shortName.length * 8 + 44)), 38] as [number, number],
          radius: 10,
          fill: isHotCollision ? errBg : (isCore ? coreBg : cardBg),
          stroke: isHotCollision ? errStroke : (isCore ? accent : borderIdle),
          lineWidth: isHotCollision ? 2 : 1.2,
          labelText: shortName,
          labelPlacement: 'center' as const,
          labelFill: labelColor,
          labelFontSize: 12,
          labelFontWeight: isCore || isHotCollision ? 600 : 500,
          shadowColor: isDark ? 'rgba(0,0,0,0.35)' : 'rgba(20,20,19,0.06)',
          shadowBlur: 10,
          shadowOffsetY: 2,
          cursor: 'pointer' as const,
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
        type: 'cubic-horizontal',
        data: { relation: e.relation || 'depends_on' },
        style: {
          stroke: edgeColor,
          lineWidth: 1.4,
          endArrow: true,
          endArrowSize: 6,
        },
      }));

    el.innerHTML = '';
    const graph = new Graph({
      container: el,
      autoFit: 'view',
      padding: [42, 42, 42, 42],
      zoomRange: [0.35, 1.05],
      animation: false,
      data: { nodes, edges: gEdges },
      layout: layoutType === 'dagre'
        ? { type: 'dagre', rankdir: 'LR', nodesep: 28, ranksep: 78 }
        : layoutType === 'radial'
          ? { type: 'radial', unitRadius: 110, preventOverlap: true, nodeSize: [164, 42] }
          : { type: 'd3-force', manyBody: { strength: -340 }, link: { distance: 165 }, collide: { radius: 75 } },
      behaviors: ['drag-canvas', 'zoom-canvas', 'drag-element', 'click-select'],
    });
    graphRef.current = graph;
    graph.on('node:click', (ev: unknown) => {
      const id = (ev as { target?: { id?: string } })?.target?.id;
      if (id && onSelectAsset) onSelectAsset(String(id));
    });
    graph.render().then(() => {
      try {
        const z = graph.getZoom();
        if (z > 1.05) graph.zoomTo(1);
      } catch { /* ignore if unmounted */ }
    }).catch(() => {});

    return () => {
      try { graph.destroy(); } catch {}
      graphRef.current = null;
    };
  }, [assets, edges, collisionPaths, layoutType, theme, onSelectAsset]);

  return (
    <div
      ref={containerRef}
      className="h-[420px] w-full rounded-2xl paper-card bg-[var(--bg-subtle)] overflow-hidden"
    />
  );
}
