// CollabHub v6.0 — Zero-Dep-Overhead Interactive SVG Mindmap via d3-hierarchy
// Replaces deprecated 647 KiB markmap-lib + markmap-view with ~15 KiB MIT/ISC collapsible tree.
import { useMemo, useState } from 'react';
import { hierarchy, tree } from 'd3-hierarchy';

interface MarkmapCardProps {
  markdown: string;
  height?: string;
}

interface TreeNode {
  id: string;
  label: string;
  children: TreeNode[];
}

function parseMarkdownTree(md: string): TreeNode {
  const lines = String(md || '# Skills').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const root: TreeNode = { id: 'root', label: 'Overview', children: [] };
  const stack: Array<{ depth: number; node: TreeNode }> = [{ depth: -1, node: root }];
  let seq = 0;

  for (const raw of lines) {
    const hMatch = /^(#{1,6})\s+(.*)$/.exec(raw.trim());
    if (hMatch) {
      const text = hMatch[2].replace(/\*\*/g, '').trim();
      if (seq === 0 && hMatch[1].length === 1) {
        root.label = text;
        seq += 1;
        continue;
      }
      const depth = hMatch[1].length;
      const node: TreeNode = { id: `n-${++seq}`, label: text, children: [] };
      while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
      stack[stack.length - 1].node.children.push(node);
      stack.push({ depth, node });
      continue;
    }
    const bMatch = /^(\s*)[-*+]\s+(.*)$/.exec(raw);
    if (bMatch) {
      const indent = bMatch[1].length;
      const depth = 10 + Math.floor(indent / 2);
      const text = bMatch[2].replace(/\*\*/g, '').trim();
      const node: TreeNode = { id: `n-${++seq}`, label: text, children: [] };
      while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
      stack[stack.length - 1].node.children.push(node);
      stack.push({ depth, node });
    }
  }
  return root;
}

export default function MarkmapCard({ markdown, height = '280px' }: MarkmapCardProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [zoom, setZoom] = useState(1);

  const layout = useMemo(() => {
    const rawTree = parseMarkdownTree(markdown);
    const prune = (n: TreeNode): TreeNode => ({
      ...n,
      children: collapsed[n.id] ? [] : n.children.map(prune),
    });
    const root = hierarchy(prune(rawTree));
    const gen = tree<TreeNode>().nodeSize([26, 210]);
    const laid = gen(root);
    const nodes = laid.descendants();
    const links = laid.links();
    let minX = 0;
    let maxX = 0;
    let maxY = 0;
    for (const nd of nodes) {
      if (nd.x < minX) minX = nd.x;
      if (nd.x > maxX) maxX = nd.x;
      if (nd.y > maxY) maxY = nd.y;
    }
    return {
      nodes,
      links,
      rawTree,
      width: Math.max(540, maxY + 260),
      height: Math.max(240, maxX - minX + 64),
      offsetY: -minX + 32,
    };
  }, [markdown, collapsed]);

  const rawChildrenCount = useMemo(() => {
    const counts = new Map<string, number>();
    const walk = (n: TreeNode) => {
      counts.set(n.id, n.children.length);
      for (const c of n.children) walk(c);
    };
    walk(layout.rawTree);
    return counts;
  }, [layout.rawTree]);

  const toggleNode = (id: string) => {
    if ((rawChildrenCount.get(id) || 0) === 0) return;
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div style={{ height }} className="relative w-full rounded-2xl bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-auto">
      <div className="sticky top-2 right-2 z-10 float-right mr-2 mt-2 flex items-center gap-1">
        <button
          type="button"
          onClick={() => setZoom((z) => Math.max(0.65, +(z - 0.15).toFixed(2)))}
          className="px-1.5 py-0.5 text-[11px] font-mono rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          -
        </button>
        <button
          type="button"
          onClick={() => setZoom(1)}
          className="px-1.5 py-0.5 text-[11px] font-mono rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          onClick={() => setZoom((z) => Math.min(1.6, +(z + 0.15).toFixed(2)))}
          className="px-1.5 py-0.5 text-[11px] font-mono rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          +
        </button>
      </div>
      <svg
        width={Math.round(layout.width * zoom)}
        height={Math.round(layout.height * zoom)}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block"
      >
        <g transform={`translate(24, ${layout.offsetY})`}>
          {layout.links.map((lk, idx) => {
            const sx = lk.source.y;
            const sy = lk.source.x;
            const tx = lk.target.y;
            const ty = lk.target.x;
            const mx = (sx + tx) / 2;
            return (
              <path
                key={idx}
                d={`M${sx},${sy} C${mx},${sy} ${mx},${ty} ${tx},${ty}`}
                fill="none"
                stroke="var(--border-strong, rgba(148,163,184,0.4))"
                strokeWidth={1.4}
              />
            );
          })}
          {layout.nodes.map((nd) => {
            const hasChildren = (rawChildrenCount.get(nd.data.id) || 0) > 0;
            const isCollapsed = Boolean(collapsed[nd.data.id]);
            return (
              <g
                key={nd.data.id}
                transform={`translate(${nd.y}, ${nd.x})`}
                onClick={() => toggleNode(nd.data.id)}
                className={hasChildren ? 'cursor-pointer' : ''}
              >
                <circle
                  r={hasChildren ? 5 : 3.5}
                  fill={isCollapsed ? 'var(--sky-accent, #0ea5e9)' : 'var(--bg-surface, #fff)'}
                  stroke="var(--sky-accent, #0ea5e9)"
                  strokeWidth={1.6}
                />
                <text
                  x={10}
                  dy="0.32em"
                  fontSize={nd.depth === 0 ? 12.5 : 11.5}
                  fontWeight={nd.depth <= 1 ? 600 : 400}
                  fill="var(--text-primary)"
                >
                  {nd.data.label.slice(0, 42)}{isCollapsed ? ` (+${rawChildrenCount.get(nd.data.id)})` : ''}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}
