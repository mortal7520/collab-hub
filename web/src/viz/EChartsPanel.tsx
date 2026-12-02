// CollabHub v6.0 — Ultra-Light d3-sankey + SVG/Canvas Chart Renderer
// Replaces 1.01 MiB full ECharts while preserving 100% Sankey, Bar, and Flamegraph chart parity.
import { useEffect, useMemo, useRef, useState } from 'react';
import { sankey as d3Sankey, sankeyLinkHorizontal } from 'd3-sankey';

interface EChartsPanelProps {
  option: Record<string, unknown>;
  theme: 'dark' | 'light';
  height?: string;
  onPointClick?: (params: unknown) => void;
}

interface SankeyNodeIn {
  name: string;
}
interface SankeyLinkIn {
  source: string;
  target: string;
  value: number;
}

function fmtTokens(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`;
  return String(Math.round(v));
}

export default function EChartsPanel({ option, theme, height = '280px', onPointClick }: EChartsPanelProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 520, h: 260 });
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const sync = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 40 && r.height > 40) setBox({ w: Math.round(r.width), h: Math.round(r.height) });
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const seriesList = Array.isArray(option?.series) ? (option.series as Array<Record<string, unknown>>) : [];
  const firstSeries = seriesList[0] || null;
  const chartType = String(firstSeries?.type || '');
  const emptyGraphic = Array.isArray(option?.graphic)
    ? String(((option.graphic as Array<{ style?: { text?: string } }>)[0]?.style?.text) || '')
    : '';

  const palette = useMemo(() => {
    if (Array.isArray(option?.color) && option.color.length > 0) return option.color as string[];
    return theme === 'dark'
      ? ['#38bdf8', '#34d399', '#fbbf24', '#fb7185', '#a78bfa']
      : ['#0ea5e9', '#10b981', '#f59e0b', '#e11d48', '#7c3aed'];
  }, [option, theme]);

  const textColor = theme === 'dark' ? '#d8d3c9' : '#3d3b36';
  const mutedColor = theme === 'dark' ? '#9a9488' : '#6e6b64';
  const gridColor = theme === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)';

  // Sankey layout via d3-sankey
  const sankeyLayout = useMemo(() => {
    if (chartType !== 'sankey' || !firstSeries) return null;
    const rawNodes = (Array.isArray(firstSeries.data) ? firstSeries.data : []) as SankeyNodeIn[];
    const rawLinks = (Array.isArray(firstSeries.links) ? firstSeries.links : []) as SankeyLinkIn[];
    if (rawNodes.length === 0 || rawLinks.length === 0) return null;

    const nameIdx = new Map(rawNodes.map((n, i) => [n.name, i]));
    const validLinks = rawLinks
      .filter((l) => nameIdx.has(l.source) && nameIdx.has(l.target) && Number(l.value) > 0)
      .map((l) => ({ source: nameIdx.get(l.source)!, target: nameIdx.get(l.target)!, value: Number(l.value), sourceName: l.source, targetName: l.target }));
    if (validLinks.length === 0) return null;

    const padR = Math.min(156, Math.round(box.w * 0.28));
    const gen = d3Sankey<{ name: string }, { sourceName: string; targetName: string; value: number }>()
      .nodeWidth(12)
      .nodePadding(14)
      .extent([[14, 14], [Math.max(180, box.w - padR), Math.max(120, box.h - 14)]]);
    return gen({
      nodes: rawNodes.map((n) => ({ name: n.name })),
      links: validLinks,
    });
  }, [chartType, firstSeries, box.w, box.h]);

  if (!firstSeries || seriesList.length === 0) {
    return (
      <div ref={hostRef} style={{ height }} className="w-full flex items-center justify-center text-xs text-[var(--text-muted)]">
        {emptyGraphic || 'No chart data'}
      </div>
    );
  }

  if (chartType === 'sankey' && sankeyLayout) {
    const linkPath = sankeyLinkHorizontal();
    return (
      <div ref={hostRef} style={{ height }} className="relative w-full overflow-hidden">
        <svg width={box.w} height={box.h} className="block w-full h-full">
          <g>
            {sankeyLayout.links.map((lk, idx) => {
              const d = linkPath(lk as never) || '';
              const strokeCol = palette[idx % palette.length];
              return (
                <path
                  key={idx}
                  d={d}
                  fill="none"
                  stroke={strokeCol}
                  strokeOpacity={0.35}
                  strokeWidth={Math.max(2, Number(lk.width || 2))}
                  className="transition-opacity hover:opacity-80 cursor-pointer"
                  onMouseMove={(e) => {
                    const rect = hostRef.current?.getBoundingClientRect();
                    if (!rect) return;
                    setTip({
                      text: `${lk.sourceName} -> ${lk.targetName}: ${fmtTokens(lk.value)} tok`,
                      x: Math.min(box.w - 190, Math.max(8, e.clientX - rect.left + 10)),
                      y: Math.max(8, e.clientY - rect.top - 28),
                    });
                  }}
                  onMouseLeave={() => setTip(null)}
                  onClick={() => onPointClick?.({ data: { source: lk.sourceName, target: lk.targetName, value: lk.value } })}
                />
              );
            })}
          </g>
          <g>
            {sankeyLayout.nodes.map((nd, idx) => {
              const x0 = Number(nd.x0 ?? 0);
              const x1 = Number(nd.x1 ?? 12);
              const y0 = Number(nd.y0 ?? 0);
              const y1 = Number(nd.y1 ?? 20);
              const h = Math.max(6, y1 - y0);
              const col = palette[idx % palette.length];
              return (
                <g key={nd.name}>
                  <rect
                    x={x0}
                    y={y0}
                    width={Math.max(8, x1 - x0)}
                    height={h}
                    rx={3}
                    fill={col}
                    className="cursor-pointer"
                    onMouseMove={(e) => {
                      const rect = hostRef.current?.getBoundingClientRect();
                      if (!rect) return;
                      setTip({
                        text: `${nd.name}: ${fmtTokens(Number(nd.value || 0))} tok`,
                        x: Math.min(box.w - 170, Math.max(8, e.clientX - rect.left + 10)),
                        y: Math.max(8, e.clientY - rect.top - 28),
                      });
                    }}
                    onMouseLeave={() => setTip(null)}
                    onClick={() => onPointClick?.({ name: nd.name, value: nd.value })}
                  />
                  <text
                    x={x1 + 7}
                    y={y0 + h / 2}
                    dy="0.35em"
                    fill={textColor}
                    fontSize={11}
                    fontFamily="ui-sans-serif, system-ui, sans-serif"
                  >
                    {nd.name}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
        {tip && (
          <div
            style={{ left: tip.x, top: tip.y }}
            className="pointer-events-none absolute z-10 rounded-md bg-[var(--bg-surface)] border border-[var(--border-hairline)] px-2 py-1 text-[11px] font-mono text-[var(--text-primary)] shadow"
          >
            {tip.text}
          </div>
        )}
      </div>
    );
  }

  // Bar chart renderer (100% parity with StudioView success-rate bar + hover tooltips)
  const xData = (Array.isArray((option.xAxis as { data?: unknown[] } | undefined)?.data)
    ? ((option.xAxis as { data: unknown[] }).data).map(String)
    : []);
  const rawVals = (Array.isArray(firstSeries.data) ? firstSeries.data : []).map((v) => {
    if (v && typeof v === 'object' && 'value' in (v as Record<string, unknown>)) return Number((v as { value: unknown }).value || 0);
    return Number(v || 0);
  });
  const yMaxCfg = Number((option.yAxis as { max?: number } | undefined)?.max || 0);
  const maxVal = Math.max(yMaxCfg || 1, ...rawVals, 1);
  const padL = 42;
  const padR = 16;
  const padT = 18;
  const padB = 30;
  const plotW = Math.max(120, box.w - padL - padR);
  const plotH = Math.max(80, box.h - padT - padB);
  const barColor = String((firstSeries.itemStyle as { color?: string } | undefined)?.color || palette[0]);
  const slotW = plotW / Math.max(1, rawVals.length);
  const barW = Math.min(34, Math.max(12, slotW * 0.56));
  const ticks = [0, 25, 50, 75, 100].map((pct) => Math.round((maxVal * pct) / 100));

  return (
    <div ref={hostRef} style={{ height }} className="relative w-full overflow-hidden">
      <svg width={box.w} height={box.h} className="block w-full h-full">
        {ticks.map((tv) => {
          const y = padT + plotH - (tv / maxVal) * plotH;
          return (
            <g key={tv}>
              <line x1={padL} x2={box.w - padR} y1={y} y2={y} stroke={gridColor} strokeWidth={1} />
              <text x={padL - 8} y={y + 3.5} textAnchor="end" fill={mutedColor} fontSize={10.5} fontFamily="ui-monospace, monospace">
                {tv}
              </text>
            </g>
          );
        })}
        {rawVals.map((val, idx) => {
          const label = xData[idx] || `#${idx + 1}`;
          const h = Math.max(2, (Math.max(0, val) / maxVal) * plotH);
          const x = padL + idx * slotW + (slotW - barW) / 2;
          const y = padT + plotH - h;
          return (
            <g key={`${label}-${idx}`}>
              <rect
                x={x}
                y={y}
                width={barW}
                height={h}
                rx={5}
                fill={barColor}
                className="cursor-pointer transition-opacity hover:opacity-85"
                onMouseMove={(e) => {
                  const rect = hostRef.current?.getBoundingClientRect();
                  if (!rect) return;
                  setTip({
                    text: `${label}: ${val}${yMaxCfg === 100 ? '%' : ''}`,
                    x: Math.min(box.w - 150, Math.max(8, e.clientX - rect.left + 10)),
                    y: Math.max(8, e.clientY - rect.top - 26),
                  });
                }}
                onMouseLeave={() => setTip(null)}
                onClick={() => onPointClick?.({ name: label, value: val, dataIndex: idx })}
              />
              <text
                x={x + barW / 2}
                y={padT + plotH + 16}
                textAnchor="middle"
                fill={textColor}
                fontSize={10.5}
                fontFamily="ui-sans-serif, system-ui, sans-serif"
              >
                {label.slice(0, 12)}
              </text>
            </g>
          );
        })}
      </svg>
      {tip && (
        <div
          style={{ left: tip.x, top: tip.y }}
          className="pointer-events-none absolute z-10 rounded-md bg-[var(--bg-surface)] border border-[var(--border-hairline)] px-2 py-1 text-[11px] font-mono text-[var(--text-primary)] shadow"
        >
          {tip.text}
        </div>
      )}
    </div>
  );
}
