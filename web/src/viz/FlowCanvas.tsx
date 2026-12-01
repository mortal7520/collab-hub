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
import { toast } from 'sonner';
import { apiPost } from '../lib/api';
import { formatStateLabel, type Lang, tr } from '../lib/i18n';
import type { TaskRow } from '../lib/types';

interface TaskNodeData extends Record<string, unknown> {
  task: TaskRow;
  label: string;
  lang: Lang;
}

function AgentTaskNode({ data }: NodeProps<Node<TaskNodeData>>) {
  const t = data.task;
  const lang = data.lang || 'zh';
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
      ? 'border-[var(--accent-primary)]'
      : ['failed', 'needs_input'].includes(t.state)
        ? 'border-[var(--status-err)]'
        : 'border-[var(--border-hairline)]';

  return (
    <div
      className={`min-w-[235px] max-w-[270px] rounded-2xl px-4 py-3 bg-[var(--bg-surface)] border ${activeBorder}`}
      style={{ boxShadow: 'var(--shadow-paper)' }}
    >
      <Handle type="target" position={Position.Left} className="!w-2.5 !h-2.5 !bg-[var(--accent-primary)] !border-2 !border-[var(--bg-surface)]" />
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
          <span className={`w-2 h-2 rounded-sm ${dotColor}`} />
          {t.member}
        </span>
        <span className="text-[11px] px-2 py-0.5 rounded-md subtle-band text-[var(--text-secondary)]">
          {formatStateLabel(lang, t.state)}
        </span>
      </div>
      <div className="text-[13px] font-semibold text-[var(--text-primary)] truncate mt-1.5">{t.title || t.task_id}</div>
      {t.branch_name && (
        <div className="text-[11px] font-mono text-[var(--text-muted)] truncate mt-1">{t.branch_name}</div>
      )}
      <Handle type="source" position={Position.Right} className="!w-2.5 !h-2.5 !bg-[var(--accent-primary)] !border-2 !border-[var(--bg-surface)]" />
    </div>
  );
}

const nodeTypes = { agentTask: AgentTaskNode };

interface FlowCanvasProps {
  tasks: TaskRow[];
  handoffs?: Array<{ from_task_id: string; to_task_id?: string | null; validation_status: string }>;
  theme: 'dark' | 'light';
  lang?: Lang;
  onSelectTask?: (task: TaskRow) => void;
}

export default function FlowCanvas({ tasks, handoffs = [], theme, lang = 'zh', onSelectTask }: FlowCanvasProps) {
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
        position: { x: 48 + col * 340, y: 48 + row * 150 },
        data: { task: t, label: t.title || t.task_id, lang },
      };
    });

    const builtEdges: Edge[] = [];
    const surfaceBg = theme === 'dark' ? '#12161f' : '#ffffff';
    const okColor = theme === 'dark' ? '#34d399' : '#059669';
    const errColor = theme === 'dark' ? '#fb7185' : '#e11d48';
    const idleColor = theme === 'dark' ? '#64748b' : '#94a3b8';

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
          type: 'smoothstep',
          animated: t.state === 'running' || t.state === 'dispatched',
          label: isGood
            ? tr(lang, 'Handoff OK', '交接已验')
            : (isBad ? tr(lang, 'Rejected', '交接未过') : undefined),
          labelBgStyle: {
            fill: surfaceBg,
            fillOpacity: 0.96,
            stroke: isBad ? errColor : okColor,
            strokeWidth: 0.75,
          },
          labelBgPadding: [8, 4] as [number, number],
          labelBgBorderRadius: 6,
          style: {
            stroke: isBad ? errColor : (isGood ? okColor : idleColor),
            strokeWidth: isBad || isGood ? 2 : 1.5,
          },
          labelStyle: { fill: isBad ? errColor : okColor, fontSize: 11, fontWeight: 500 },
        });
      }
    }

    setNodes(builtNodes);
    setEdges(builtEdges);
  }, [tasks, handoffs, theme, lang, setNodes, setEdges]);

  const onConnect = useCallback(
    async (conn: Connection) => {
      if (!conn.source || !conn.target) return;
      const prevEdges = edges;
      setEdges((eds) => addEdge({ ...conn, type: 'smoothstep', animated: true }, eds));
      const existingDeps = prevEdges
        .filter((e) => e.target === conn.target)
        .map((e) => e.source);
      const nextDeps = [...new Set([...existingDeps, conn.source])];
      try {
        await apiPost('/api/tasks/dependencies', { task_id: conn.target, depends_on: nextDeps });
        toast.success(tr(lang, 'Dependency persisted', '任务依赖关系已持久化'));
      } catch (err) {
        setEdges(prevEdges);
        toast.error(String((err as Error).message || err));
      }
    },
    [edges, lang, setEdges],
  );

  return (
    <div className="h-[480px] w-full rounded-2xl overflow-hidden paper-card bg-[var(--bg-subtle)]">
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
        fitViewOptions={{ padding: 0.25, maxZoom: 1.05 }}
      >
        <Background
          gap={22}
          size={1.2}
          color={theme === 'dark' ? 'rgba(244,241,234,0.1)' : 'rgba(20,20,19,0.1)'}
        />
        <Controls showInteractive={false} />
        <MiniMap pannable zoomable />
      </ReactFlow>
    </div>
  );
}
