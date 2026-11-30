import { useCallback, useEffect } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  Handle,
  Position,
  addEdge,
  useNodesState,
  useEdgesState,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { TaskRow } from '../lib/types';

interface TaskNodeData extends Record<string, unknown> {
  task: TaskRow;
  label: string;
}

function AgentTaskNode({ data }: NodeProps<Node<TaskNodeData>>) {
  const t = data.task;
  const dotColor =
    t.state === 'running' || t.state === 'dispatched'
      ? 'bg-[var(--status-warn)]'
      : t.state === 'completed'
        ? 'bg-[var(--status-ok)]'
        : ['failed', 'needs_input', 'stalled', 'uncertain'].includes(t.state)
          ? 'bg-[var(--status-err)]'
          : 'bg-[var(--text-muted)]';
  const activeBorder =
    t.state === 'running'
      ? 'border-amber-400/70'
      : ['failed', 'needs_input'].includes(t.state)
        ? 'border-red-500/70'
        : 'border-[var(--border-strong)]';

  return (
    <div className={`min-w-[205px] max-w-[240px] rounded-lg px-3 py-2 bg-[var(--bg-surface)] border ${activeBorder} shadow-md`}>
      <Handle type="target" position={Position.Left} className="!w-2 !h-2 !bg-[var(--text-secondary)]" />
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11px] font-mono text-[var(--text-secondary)]">
          <span className={`w-2 h-2 rounded-full ${dotColor}`} />
          {t.member}
        </span>
        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] text-[var(--text-muted)]">
          {t.state}
        </span>
      </div>
      <div className="text-xs font-medium text-[var(--text-primary)] truncate mt-1">{t.title || t.task_id}</div>
      {t.branch_name && (
        <div className="text-[10px] font-mono text-[var(--text-muted)] truncate mt-0.5">{t.branch_name}</div>
      )}
      <Handle type="source" position={Position.Right} className="!w-2 !h-2 !bg-[var(--text-secondary)]" />
    </div>
  );
}

const nodeTypes = { agentTask: AgentTaskNode };

interface FlowCanvasProps {
  tasks: TaskRow[];
  handoffs?: Array<{ from_task_id: string; to_task_id?: string | null; validation_status: string }>;
  theme: 'dark' | 'light';
  onSelectTask?: (task: TaskRow) => void;
}

export default function FlowCanvas({ tasks, handoffs = [], theme, onSelectTask }: FlowCanvasProps) {
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<TaskNodeData>>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  useEffect(() => {
    const ordered = [...tasks].slice(0, 18).reverse();
    const byId = new Map(ordered.map((t) => [t.task_id, t]));
    const contractStatus = new Map<string, string>();
    for (const h of handoffs) {
      contractStatus.set(`${h.from_task_id}->${h.to_task_id || ''}`, h.validation_status);
    }

    const depMap = new Map<string, string[]>();
    for (const t of ordered) {
      const deps = Array.isArray(t.depends_on) && t.depends_on.length > 0
        ? t.depends_on
        : (t.parent_task_id ? [t.parent_task_id] : []);
      depMap.set(t.task_id, deps.filter((d) => byId.has(d)));
    }
    const depthCache = new Map<string, number>();
    const calcDepth = (id: string, seen = new Set<string>()): number => {
      if (depthCache.has(id)) return depthCache.get(id)!;
      if (seen.has(id)) return 0;
      seen.add(id);
      const parents = depMap.get(id) || [];
      const d = parents.length ? Math.max(...parents.map((p) => calcDepth(p, seen) + 1)) : 0;
      depthCache.set(id, d);
      return d;
    };
    const rowCounters = new Map<number, number>();
    const builtNodes: Node<TaskNodeData>[] = ordered.map((t) => {
      const col = calcDepth(t.task_id);
      const row = rowCounters.get(col) || 0;
      rowCounters.set(col, row + 1);
      return {
        id: t.task_id,
        type: 'agentTask',
        position: { x: 40 + col * 290, y: 40 + row * 125 },
        data: { task: t, label: t.title || t.task_id },
      };
    });

    const builtEdges: Edge[] = [];
    for (const t of ordered) {
      const deps = Array.isArray(t.depends_on) && t.depends_on.length > 0
        ? t.depends_on
        : (t.parent_task_id ? [t.parent_task_id] : []);
      for (const dep of deps) {
        if (!byId.has(dep)) continue;
        const cStat = contractStatus.get(`${dep}->${t.task_id}`);
        const isBad = cStat === 'rejected';
        const isGood = cStat === 'valid';
        builtEdges.push({
          id: `${dep}->${t.task_id}`,
          source: dep,
          target: t.task_id,
          animated: t.state === 'running' || t.state === 'dispatched',
          label: isGood ? 'handoff ok' : (isBad ? 'handoff rejected' : undefined),
          labelBgStyle: { fill: theme === 'dark' ? '#111114' : '#ffffff', fillOpacity: 0.92 },
          labelBgPadding: [4, 2] as [number, number],
          style: {
            stroke: isBad ? '#ef4444' : (isGood ? '#10b981' : (theme === 'dark' ? '#71717a' : '#a1a1aa')),
            strokeWidth: isBad || isGood ? 2 : 1.5,
          },
          labelStyle: { fill: isBad ? '#ef4444' : '#10b981', fontSize: 10 },
        });
      }
    }

    setNodes(builtNodes);
    setEdges(builtEdges);
  }, [tasks, handoffs, theme, setNodes, setEdges]);

  const onConnect = useCallback(
    (conn: Connection) => setEdges((eds) => addEdge({ ...conn, animated: true }, eds)),
    [setEdges],
  );

  return (
    <div className="h-[460px] w-full rounded-xl overflow-hidden border border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onNodeClick={(_, node) => {
          const t = (node.data as TaskNodeData)?.task;
          if (t && onSelectTask) onSelectTask(t);
        }}
        colorMode={theme}
        fitView
      >
        <Background gap={18} size={1} />
        <Controls />
        <MiniMap pannable zoomable />
      </ReactFlow>
    </div>
  );
}
