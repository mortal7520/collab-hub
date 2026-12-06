import { useEffect, useRef, useState } from 'react';
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation } from 'd3-force';
import { quadtree } from 'd3-quadtree';
import { computeElkLayout } from '../lib/elkClient';
import { type Lang, tr } from '../lib/i18n';

export interface GraphAssetNode { asset_id: string; name: string; ref_path?: string; pagerank?: number; kind?: string }
export interface GraphAssetEdge { from_asset_id: string; to_asset_id: string; relation?: string }
interface PlacedNode { id: string; label: string; fullPath: string; pagerank: number; isCore: boolean; isHot: boolean; x: number; y: number; w: number; h: number }

function layoutNodes(layoutType: 'dagre' | 'd3-force' | 'radial', nodes: PlacedNode[], edges: Array<{ source: string; target: string }>) {
  if (layoutType === 'dagre') {
    nodes.forEach((n, i) => {
      n.x = (i % 4) * 220;
      n.y = Math.floor(i / 4) * 64;
    });
    return;
  }
  if (layoutType === 'radial') {
    [...nodes].sort((a, b) => b.pagerank - a.pagerank).forEach((n, idx) => {
      if (idx === 0) return;
      const ring = Math.floor(Math.sqrt(idx * 1.4));
      const start = Math.floor((ring * ring) / 1.4);
      const next = Math.max(start + 1, Math.floor(((ring + 1) * (ring + 1)) / 1.4));
      const angle = ((idx - start) / Math.max(6, next - start)) * Math.PI * 2 + ring * 0.45;
      n.x = Math.cos(angle) * ring * 145;
      n.y = Math.sin(angle) * ring * 145;
    });
    return;
  }
  const simNodes = nodes.map((n) => ({ id: n.id, x: 0, y: 0, ref: n }));
  const sim = forceSimulation(simNodes)
    .force('link', forceLink(edges.map((e) => ({ ...e }))).id((d) => (d as { id: string }).id).distance(145).strength(0.35))
    .force('charge', forceManyBody().strength(-260))
    .force('collide', forceCollide(72))
    .force('center', forceCenter(0, 0))
    .stop();
  const ticks = nodes.length > 150 ? 90 : 140;
  for (let i = 0; i < ticks; i += 1) sim.tick();
  for (const sn of simNodes) {
    sn.ref.x = Number(sn.x || 0);
    sn.ref.y = Number(sn.y || 0);
  }
}

export default function CodeStarGraph({ assets, edges, collisionPaths = [], layoutType, theme, lang = 'en', onSelectAsset }: {
  assets: GraphAssetNode[];
  edges: GraphAssetEdge[];
  collisionPaths?: string[];
  layoutType: 'dagre' | 'd3-force' | 'radial';
  theme: 'dark' | 'light';
  lang?: Lang;
  onSelectAsset?: (assetId: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hovered, setHovered] = useState<{ label: string; fullPath: string; pagerank: number; x: number; y: number } | null>(null);
  const [nodeCount, setNodeCount] = useState(0);

  useEffect(() => {
    const [wrap, canvas] = [wrapRef.current, canvasRef.current];
    if (!wrap || !canvas) return;
    const collisionSet = new Set(collisionPaths.map((p) => p.toLowerCase()));
    const visible = assets.slice(0, 600);
    setNodeCount(visible.length);
    const validIds = new Set(visible.map((a) => a.asset_id));

    const nodes: PlacedNode[] = visible.map((a) => {
      const fullPath = String(a.ref_path || a.name || '');
      const pr = Number(a.pagerank ?? 0.35);
      const label = String(a.name || a.asset_id).slice(0, 22);
      return { id: a.asset_id, label, fullPath, pagerank: pr, isCore: pr > 0.72, isHot: collisionSet.has(fullPath.toLowerCase()), x: 0, y: 0, w: Math.max(118, Math.min(184, label.length * 7.4 + 34)), h: 34 };
    });

    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const seen = new Set<string>();
    const cleanEdges: Array<{ source: string; target: string }> = [];
    for (const e of edges) {
      if (!e.from_asset_id || !e.to_asset_id || e.from_asset_id === e.to_asset_id || !validIds.has(e.from_asset_id) || !validIds.has(e.to_asset_id)) continue;
      const key = `${e.from_asset_id}->${e.to_asset_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cleanEdges.push({ source: e.from_asset_id, target: e.to_asset_id });
      if (cleanEdges.length >= 1200) break;
    }

    layoutNodes(layoutType, nodes, cleanEdges);
    const qt = quadtree<PlacedNode>().x((d) => d.x).y((d) => d.y).addAll(nodes);
    const view = { scale: 1, tx: 0, ty: 0 };
    const getDims = () => {
      const r = wrap.getBoundingClientRect();
      return { w: Math.max(320, r.width), h: Math.max(320, r.height) };
    };

    const fitView = () => {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const n of nodes) {
        minX = Math.min(minX, n.x - n.w / 2);
        maxX = Math.max(maxX, n.x + n.w / 2);
        minY = Math.min(minY, n.y - n.h / 2);
        maxY = Math.max(maxY, n.y + n.h / 2);
      }
      if (!Number.isFinite(minX)) [minX, maxX, minY, maxY] = [-100, 100, -100, 100];
      const { w, h } = getDims();
      view.scale = Math.max(0.2, Math.min(1.05, Math.min((w - 88) / Math.max(120, maxX - minX), (h - 88) / Math.max(120, maxY - minY))));
      view.tx = w / 2 - ((minX + maxX) / 2) * view.scale;
      view.ty = h / 2 - ((minY + maxY) / 2) * view.scale;
    };

    const col = theme === 'dark'
      ? { card: '#161b26', core: '#0f2334', err: '#34161e', label: '#f1f5f9', border: '#2a3346', accent: '#38bdf8', errS: '#fb7185', edge: 'rgba(241,245,249,0.22)' }
      : { card: '#ffffff', core: '#f0f9ff', err: '#fff1f2', label: '#0f172a', border: '#cbd5e1', accent: '#0ea5e9', errS: '#e11d48', edge: 'rgba(15,23,42,0.20)' };

    let activeHoverId: string | null = null;
    let rafId = 0;

    const draw = () => {
      rafId = 0;
      const { w, h } = getDims();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.save();
      ctx.translate(view.tx, view.ty);
      ctx.scale(view.scale, view.scale);

      const [vMinX, vMaxX, vMinY, vMaxY] = [-view.tx / view.scale - 220, (w - view.tx) / view.scale + 220, -view.ty / view.scale - 120, (h - view.ty) / view.scale + 120];
      ctx.strokeStyle = col.edge;
      ctx.lineWidth = 1.3 / Math.max(0.5, view.scale);
      ctx.beginPath();
      for (const e of cleanEdges) {
        const [s, t] = [nodeById.get(e.source), nodeById.get(e.target)];
        if (!s || !t || (s.x < vMinX && t.x < vMinX) || (s.x > vMaxX && t.x > vMaxX) || (s.y < vMinY && t.y < vMinY) || (s.y > vMaxY && t.y > vMaxY)) continue;
        const midX = (s.x + t.x) / 2;
        ctx.moveTo(s.x, s.y);
        ctx.bezierCurveTo(midX, s.y, midX, t.y, t.x, t.y);
      }
      ctx.stroke();

      const showLabels = view.scale >= 0.42;
      ctx.font = '500 11.5px ui-sans-serif, system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const n of nodes) {
        if (n.x < vMinX || n.x > vMaxX || n.y < vMinY || n.y > vMaxY) continue;
        ctx.beginPath();
        ctx.roundRect(n.x - n.w / 2, n.y - n.h / 2, n.w, n.h, 8);
        ctx.fillStyle = n.isHot ? col.err : n.isCore ? col.core : col.card;
        ctx.fill();
        ctx.lineWidth = n.id === activeHoverId ? 2.4 : n.isHot ? 2 : 1.15;
        ctx.strokeStyle = n.id === activeHoverId ? col.accent : n.isHot ? col.errS : n.isCore ? col.accent : col.border;
        ctx.stroke();
        if (showLabels) {
          ctx.fillStyle = col.label;
          ctx.fillText(n.label, n.x, n.y);
        }
      }
      ctx.restore();
    };

    const scheduleDraw = () => {
      if (!rafId) rafId = requestAnimationFrame(draw);
    };
    fitView();
    scheduleDraw();

    let disposed = false;
    if (layoutType === 'dagre' && nodes.length > 0) {
      void computeElkLayout({ nodes: nodes.map(({ id, w, h }) => ({ id, width: w, height: h })), edges: cleanEdges.map((edge, idx) => ({ ...edge, id: String(idx) })), compact: true }).then(({ positions, source }) => {
        if (disposed || source === 'fallback') return;
        qt.removeAll(nodes);
        for (const n of nodes) {
          const p = positions[n.id];
          if (!p) continue;
          n.x = p.x + n.w / 2;
          n.y = p.y + n.h / 2;
        }
        qt.addAll(nodes);
        fitView();
        scheduleDraw();
      });
    }

    let dragging = false, moved = false, lastX = 0, lastY = 0;
    const hitTest = (cx: number, cy: number): PlacedNode | null => {
      const r = canvas.getBoundingClientRect();
      const [wx, wy] = [(cx - r.left - view.tx) / view.scale, (cy - r.top - view.ty) / view.scale];
      const hit = qt.find(wx, wy, 100);
      return hit && Math.abs(wx - hit.x) <= hit.w / 2 + 4 && Math.abs(wy - hit.y) <= hit.h / 2 + 4 ? hit : null;
    };

    const onDown = (e: PointerEvent) => {
      dragging = true;
      moved = false;
      lastX = e.clientX;
      lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    };
    const onMove = (e: PointerEvent) => {
      if (dragging) {
        const [dx, dy] = [e.clientX - lastX, e.clientY - lastY];
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
        lastX = e.clientX;
        lastY = e.clientY;
        view.tx += dx;
        view.ty += dy;
        scheduleDraw();
        return;
      }
      const hit = hitTest(e.clientX, e.clientY);
      if ((hit?.id ?? null) !== activeHoverId) {
        activeHoverId = hit?.id ?? null;
        canvas.style.cursor = hit ? 'pointer' : 'grab';
        scheduleDraw();
      }
      if (hit) {
        const r = wrap.getBoundingClientRect();
        setHovered({ label: hit.label, fullPath: hit.fullPath, pagerank: hit.pagerank, x: Math.min(r.width - 210, Math.max(12, e.clientX - r.left + 12)), y: Math.min(r.height - 64, Math.max(12, e.clientY - r.top + 12)) });
      } else setHovered(null);
    };
    const onUp = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      if (!moved && onSelectAsset) {
        const hit = hitTest(e.clientX, e.clientY);
        if (hit) onSelectAsset(hit.id);
      }
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = canvas.getBoundingClientRect();
      const [mx, my] = [e.clientX - r.left, e.clientY - r.top];
      const next = Math.max(0.2, Math.min(2.4, view.scale * (e.deltaY < 0 ? 1.12 : 0.89)));
      view.tx = mx - ((mx - view.tx) / view.scale) * next;
      view.ty = my - ((my - view.ty) / view.scale) * next;
      view.scale = next;
      scheduleDraw();
    };

    const ro = new ResizeObserver(scheduleDraw);
    ro.observe(wrap);
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      disposed = true;
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('wheel', onWheel);
    };
  }, [assets, edges, collisionPaths, layoutType, theme, onSelectAsset]);

  return (
    <div ref={wrapRef} className="relative h-[420px] w-full rounded-2xl paper-card bg-[var(--bg-subtle)] overflow-hidden select-none">
      <canvas ref={canvasRef} className="block w-full h-full cursor-grab active:cursor-grabbing" />
      <div className="pointer-events-none absolute top-2.5 right-3 text-[11px] font-mono text-[var(--text-muted)] bg-[var(--bg-surface)]/85 px-2 py-0.5 rounded border border-[var(--border-hairline)]">
        Canvas2D 60fps | {nodeCount} {tr(lang, 'nodes', '节点')}
      </div>
      {nodeCount === 0 && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center">
          <div className="rounded-xl bg-[var(--bg-solid)]/95 border border-[var(--border-hairline)] px-5 py-4 max-w-sm shadow-xs">
            <div className="text-[13px] font-semibold text-[var(--text-primary)]">{tr(lang, 'No code modules indexed yet', '尚未建立代码依赖图谱索引')}</div>
            <p className="text-xs text-[var(--text-muted)] mt-1 leading-relaxed">{tr(lang, 'Click Rescan above to index repository files and visualize module PageRank and blast radius.', '点击右上角“重扫图谱”即可扫描项目代码并可视化模块 PageRank 与爆炸半径。')}</p>
          </div>
        </div>
      )}
      {hovered && (
        <div style={{ left: hovered.x, top: hovered.y }} className="pointer-events-none absolute z-10 max-w-[240px] rounded-lg bg-[var(--bg-surface)] border border-[var(--border-hairline)] px-2.5 py-1.5 text-[11px] shadow-md">
          <div className="font-semibold text-[var(--text-primary)] truncate">{hovered.label}</div>
          <div className="font-mono text-[10px] text-[var(--text-muted)] truncate">{hovered.fullPath}</div>
          <div className="text-[10px] text-[var(--sky-accent)] mt-0.5">PageRank {hovered.pagerank.toFixed(3)}</div>
        </div>
      )}
    </div>
  );
}
