import { useMemo, useState } from 'react';
import { hierarchy, tree } from 'd3-hierarchy';

interface TreeNode { id: string; label: string; children: TreeNode[] }

function parseMarkdownTree(md: string): TreeNode {
  const root: TreeNode = { id: 'root', label: 'Overview', children: [] };
  const stack: Array<{ depth: number; node: TreeNode }> = [{ depth: -1, node: root }];
  let seq = 0;

  const pushNode = (depth: number, text: string) => {
    const node: TreeNode = { id: `n-${++seq}`, label: text.replace(/\*\*/g, '').trim(), children: [] };
    while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
    stack[stack.length - 1].node.children.push(node);
    stack.push({ depth, node });
  };

  for (const raw of String(md || '# Skills').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const hMatch = /^(#{1,6})\s+(.*)$/.exec(raw.trim());
    if (hMatch) {
      if (seq === 0 && hMatch[1].length === 1) {
        root.label = hMatch[2].replace(/\*\*/g, '').trim();
        seq += 1;
      } else {
        pushNode(hMatch[1].length, hMatch[2]);
      }
      continue;
    }
    const bMatch = /^(\s*)[-*+]\s+(.*)$/.exec(raw);
    if (bMatch) pushNode(10 + Math.floor(bMatch[1].length / 2), bMatch[2]);
  }
  return root;
}

const ZOOM_BTN_CLS = 'px-1.5 py-0.5 text-[11px] font-mono rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]';

export default function MarkmapCard({ markdown, height = '280px' }: { markdown: string; height?: string }) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [zoom, setZoom] = useState(1);

  const layout = useMemo(() => {
    const rawTree = parseMarkdownTree(markdown);
    const counts = new Map<string, number>();
    const prune = (n: TreeNode): TreeNode => {
      counts.set(n.id, n.children.length);
      return { ...n, children: collapsed[n.id] ? [] : n.children.map(prune) };
    };
    const laid = tree<TreeNode>().nodeSize([26, 210])(hierarchy(prune(rawTree)));
    const nodes = laid.descendants();
    let minX = 0, maxX = 0, maxY = 0;
    for (const nd of nodes) {
      if (nd.x < minX) minX = nd.x;
      if (nd.x > maxX) maxX = nd.x;
      if (nd.y > maxY) maxY = nd.y;
    }
    return { nodes, links: laid.links(), counts, width: Math.max(540, maxY + 260), height: Math.max(240, maxX - minX + 64), offsetY: -minX + 32 };
  }, [markdown, collapsed]);

  return (
    <div style={{ height }} className="relative w-full rounded-2xl bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-auto">
      <div className="sticky top-2 right-2 z-10 float-right mr-2 mt-2 flex items-center gap-1">
        <button type="button" onClick={() => setZoom((z) => Math.max(0.65, +(z - 0.15).toFixed(2)))} className={ZOOM_BTN_CLS}>-</button>
        <button type="button" onClick={() => setZoom(1)} className={ZOOM_BTN_CLS}>{Math.round(zoom * 100)}%</button>
        <button type="button" onClick={() => setZoom((z) => Math.min(1.6, +(z + 0.15).toFixed(2)))} className={ZOOM_BTN_CLS}>+</button>
      </div>
      <svg width={Math.round(layout.width * zoom)} height={Math.round(layout.height * zoom)} viewBox={`0 0 ${layout.width} ${layout.height}`} className="block">
        <g transform={`translate(24, ${layout.offsetY})`}>
          {layout.links.map((lk, idx) => {
            const mx = (lk.source.y + lk.target.y) / 2;
            return <path key={idx} d={`M${lk.source.y},${lk.source.x} C${mx},${lk.source.x} ${mx},${lk.target.x} ${lk.target.y},${lk.target.x}`} fill="none" stroke="var(--border-strong, rgba(148,163,184,0.4))" strokeWidth={1.4} />;
          })}
          {layout.nodes.map((nd) => {
            const childCount = layout.counts.get(nd.data.id) || 0;
            const isCollapsed = Boolean(collapsed[nd.data.id]);
            return (
              <g key={nd.data.id} transform={`translate(${nd.y}, ${nd.x})`} onClick={() => childCount > 0 && setCollapsed((prev) => ({ ...prev, [nd.data.id]: !prev[nd.data.id] }))} className={childCount > 0 ? 'cursor-pointer' : ''}>
                <circle r={childCount > 0 ? 5 : 3.5} fill={isCollapsed ? 'var(--sky-accent, #0ea5e9)' : 'var(--bg-surface, #fff)'} stroke="var(--sky-accent, #0ea5e9)" strokeWidth={1.6} />
                <text x={10} dy="0.32em" fontSize={nd.depth === 0 ? 12.5 : 11.5} fontWeight={nd.depth <= 1 ? 600 : 400} fill="var(--text-primary)">
                  {nd.data.label.slice(0, 42)}{isCollapsed ? ` (+${childCount})` : ''}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}
