import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useStore,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  AlertTriangle,
  Bot,
  GitBranch,
  Grid2x2,
  Layers,
  Lock,
  Network,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiGet, apiPost, apiPut } from '../lib/api';
import { computeElkLayout } from '../lib/elkClient';
import { formatStateLabel, Lang, tr } from '../lib/i18n';
import type {
  ArchHealthResponse,
  BlastAssetNode,
  BlastRadiusResponse,
  UiLayoutPayload,
  V5EdgeKind,
  V5NodeKind,
  V5TopologyNode,
  V5TopologyPayload,
  WorktreePreflightResponse,
} from '../lib/types';
import type { SelectedEntity } from '../stores/useWorkbenchStore';

type SemanticLod = 'macro' | 'standard' | 'micro';
type LensMode = 'topology' | 'blast' | 'dsm';

interface SpatialNodeData extends Record<string, unknown> {
  kind: V5NodeKind | 'blast_target' | 'blast_dep' | 'blast_endpoint' | 'blast_table' | 'blast_test';
  label: string;
  status: string;
  meta: Record<string, unknown>;
  lod: SemanticLod;
  lang: Lang;
  selected?: boolean;
  onForkTask?: (taskId: string) => void;
}

interface SpatialTopologyLensProps {
  lang: Lang;
  theme: 'dark' | 'light';
  projectDir: string;
  topology: V5TopologyPayload | undefined;
  selectedEntity: SelectedEntity;
  onSelectEntity: (entity: SelectedEntity) => void;
  onBackToDiff: () => void;
  onRefresh: () => void;
}

function useSemanticZoomLod(): SemanticLod {
  const zoom = useStore((s) => s.transform[2]);
  const [lod, setLod] = useState<SemanticLod>('standard');
  const lodRef = useRef<SemanticLod>('standard');

  useEffect(() => {
    const cur = lodRef.current;
    let next = cur;
    // Hysteresis bands prevent boundary jitter when panning/zooming near thresholds.
    if (cur === 'macro') {
      if (zoom >= 0.62) next = zoom >= 1.18 ? 'micro' : 'standard';
    } else if (cur === 'standard') {
      if (zoom < 0.54) next = 'macro';
      else if (zoom >= 1.18) next = 'micro';
    } else {
      if (zoom < 1.08) next = zoom < 0.54 ? 'macro' : 'standard';
    }
    if (next !== cur) {
      lodRef.current = next;
      setLod(next);
    }
  }, [zoom]);

  return lod;
}

function statusBorder(kind: string, status: string, selected?: boolean): string {
  if (selected) return 'border-[var(--sky-accent)] ring-1 ring-[var(--sky-accent)]';
  const s = String(status || '').toLowerCase();
  if (s === 'failed' || s === 'needs_input' || s === 'approval' || kind === 'gate' || s === 'blocked') {
    return 'border-[var(--status-err)]/70';
  }
  if (s === 'running' || s === 'working' || s === 'passed') {
    return 'border-[var(--status-ok)]/60';
  }
  return 'border-[var(--border-strong)]';
}

function kindIcon(kind: SpatialNodeData['kind']) {
  if (kind === 'agent') return <Bot className="w-3.5 h-3.5 text-[var(--sky-accent)] shrink-0" />;
  if (kind === 'worktree') return <GitBranch className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />;
  if (kind === 'gate') return <ShieldAlert className="w-3.5 h-3.5 text-[var(--status-err)] shrink-0" />;
  if (kind === 'room_lock') return <Lock className="w-3.5 h-3.5 text-[var(--status-warn)] shrink-0" />;
  if (kind.startsWith('blast_')) return <Layers className="w-3.5 h-3.5 text-[var(--sky-accent)] shrink-0" />;
  return <Network className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />;
}

const SpatialNodeCard = memo(function SpatialNodeCard({ data }: NodeProps<Node<SpatialNodeData>>) {
  const { kind, label, status, meta, lod, lang, selected, onForkTask } = data;
  const member = typeof meta?.member === 'string' ? meta.member : '';
  const branch = typeof meta?.branch_name === 'string' ? meta.branch_name : '';
  const taskId = typeof meta?.task_id === 'string' ? meta.task_id : '';
  const stepsTotal = Number(meta?.steps_total || 0);
  const stepsDone = Number(meta?.steps_done || 0);
  const stepsErr = Number(meta?.steps_errors || 0);
  const pct = stepsTotal > 0 ? Math.min(100, Math.round((stepsDone / stepsTotal) * 100)) : 0;

  return (
    <div
      data-spatial-node={meta?.nodeId ? String(meta.nodeId) : undefined}
      data-lod={lod}
      className={`min-w-[185px] max-w-[235px] rounded-lg px-2.5 py-2 bg-[var(--bg-solid)] border text-[var(--text-primary)] shadow-xs transition-colors ${statusBorder(kind, status, selected)}`}
    >
      <Handle type="target" position={Position.Left} className="!w-2 !h-2 !bg-[var(--sky-accent)] !border !border-[var(--bg-solid)]" />
      <div className="flex items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1.5 min-w-0">
          {kindIcon(kind)}
          <span className="font-mono text-[10px] uppercase text-[var(--text-muted)] truncate">{kind}</span>
        </span>
        <span className="px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] font-mono text-[10px] text-[var(--text-secondary)] shrink-0">
          {formatStateLabel(lang, status)}
        </span>
      </div>

      <div className="mt-1 text-[12px] font-semibold leading-snug truncate">{label}</div>

      {lod !== 'macro' && (
        <div className="mt-1 space-y-1">
          {(member || branch) && (
            <div className="font-mono text-[10px] text-[var(--text-muted)] truncate">
              {[member, branch].filter(Boolean).join(' | ')}
            </div>
          )}
          {kind === 'task' && stepsTotal > 0 && (
            <div className="space-y-0.5">
              <div className="flex items-center justify-between font-mono text-[9px] text-[var(--text-muted)]">
                <span>
                  {stepsDone}/{stepsTotal} steps
                </span>
                {stepsErr > 0 && <span className="text-[var(--status-err)]">{stepsErr} err</span>}
              </div>
              <div className="h-1 w-full rounded bg-[var(--bg-subtle)] overflow-hidden">
                <div
                  className={`h-full ${stepsErr > 0 ? 'bg-[var(--status-warn)]' : 'bg-[var(--status-ok)]'}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {lod === 'micro' && (
        <div className="mt-1.5 pt-1 border-t border-[var(--border-hairline)] flex items-center justify-between gap-1.5 text-[10px] font-mono text-[var(--text-muted)]">
          <span className="truncate">{String(meta?.latest_step_summary || meta?.detail || meta?.ref_path || taskId || kind)}</span>
          {kind === 'task' && taskId && onForkTask && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onForkTask(taskId);
              }}
              className="px-1.5 py-0.5 rounded ghost-btn text-[10px] text-[var(--sky-accent)] shrink-0"
            >
              Fork
            </button>
          )}
        </div>
      )}

      <Handle type="source" position={Position.Right} className="!w-2 !h-2 !bg-[var(--sky-accent)] !border !border-[var(--bg-solid)]" />
    </div>
  );
});

const NODE_TYPES = { spatialCard: SpatialNodeCard };

function edgeStroke(kind: string): { stroke: string; dashed?: string } {
  if (kind === 'semantic_collision' || kind === 'blocked_by_gate') {
    return { stroke: 'var(--status-err)', dashed: '5 4' };
  }
  if (kind === 'handoff') return { stroke: 'var(--sky-accent)' };
  if (kind === 'depends_on') return { stroke: 'var(--text-primary)' };
  return { stroke: 'var(--border-strong)' };
}

function buildStressTopology(base: V5TopologyPayload | undefined): V5TopologyPayload {
  const nodes: V5TopologyNode[] = [...(base?.nodes || [])];
  const edges = [...(base?.edges || [])];
  for (let i = 1; i <= 42; i += 1) {
    const id = `task:stress_${i}`;
    nodes.push({
      id,
      kind: 'task',
      label: `Stress worker task #${i}`,
      status: i % 5 === 0 ? 'completed' : 'running',
      meta: { task_id: `stress_${i}`, member: i % 2 === 0 ? 'codex' : 'claude', steps_total: 5, steps_done: (i % 5) + 1, steps_errors: 0 },
    });
    const prev = i > 1 ? `task:stress_${i - 1}` : 'agent:codex';
    edges.push({
      id: `stress-edge-${i}`,
      kind: i % 2 === 0 ? 'depends_on' : 'assigned_to',
      source: prev,
      target: id,
      animated: i % 5 !== 0,
    });
  }
  return {
    cursor: base?.cursor || 'stress',
    generated_at: new Date().toISOString(),
    project_dir: base?.project_dir || null,
    batch_id: base?.batch_id || null,
    summary: {
      nodes_count: nodes.length,
      edges_count: edges.length,
      agents_total: 5,
      agents_ready: 5,
      blocking_gates: 0,
      active_worktrees: 2,
      collisions_count: 1,
    },
    nodes,
    edges,
  };
}

function SpatialTopologyInner({
  lang,
  theme,
  projectDir,
  topology,
  selectedEntity,
  onSelectEntity,
  onBackToDiff,
  onRefresh,
}: SpatialTopologyLensProps) {
  const qc = useQueryClient();
  const lod = useSemanticZoomLod();
  const [lens, setLens] = useState<LensMode>('topology');
  const [stressEnabled, setStressEnabled] = useState(false);
  const [elkMeta, setElkMeta] = useState<{ source: string; durationMs: number }>({ source: 'worker', durationMs: 0 });
  const [blastTarget, setBlastTarget] = useState<string>('');
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<SpatialNodeData>>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  const layoutScope = useMemo(
    () => `topology:${projectDir ? projectDir.replace(/[^a-zA-Z0-9._:/-]/g, '_').slice(0, 64) : 'global'}`,
    [projectDir],
  );

  const layoutQuery = useQuery({
    queryKey: ['v5-ui-layout', layoutScope],
    queryFn: () => apiGet<UiLayoutPayload>(`/api/v5/ui-layout?scope=${encodeURIComponent(layoutScope)}`),
    staleTime: 30000,
    retry: false,
  });

  const graphAssetsQuery = useQuery({
    queryKey: ['v5-blast-assets', projectDir],
    queryFn: () => apiGet<{ assets?: BlastAssetNode[] }>('/api/graph/overview'),
    enabled: lens === 'blast',
    staleTime: 60000,
    retry: false,
  });

  const collisionsQuery = useQuery({
    queryKey: ['v4-collisions', projectDir],
    queryFn: () =>
      apiGet<{
        worktrees?: Array<{ task_id: string; member: string; branch_name: string; touched_files?: string[] }>;
        collisions?: Array<{
          severity: string;
          kind: string;
          worktree_a: { task_id: string; branch_name: string; member: string };
          worktree_b: { task_id: string; branch_name: string; member: string };
          direct_files?: string[];
          semantic_links?: Array<{ file_a: string; file_b: string }>;
        }>;
      }>(projectDir ? `/api/v4/worktrees/collisions?project_dir=${encodeURIComponent(projectDir)}` : '/api/v4/worktrees/collisions'),
    enabled: lens === 'dsm',
    retry: false,
  });

  const archHealthQuery = useQuery({
    queryKey: ['v5-arch-health', projectDir],
    queryFn: () =>
      apiPost<ArchHealthResponse>('/api/graph/arch-health', { project_dir: projectDir || undefined }),
    enabled: lens === 'dsm',
    staleTime: 30000,
    retry: false,
  });

  const preflightQuery = useQuery({
    queryKey: ['v5-worktree-preflight', projectDir],
    queryFn: () =>
      apiGet<WorktreePreflightResponse>(
        projectDir
          ? `/api/v5/worktrees/preflight?project_dir=${encodeURIComponent(projectDir)}`
          : '/api/v5/worktrees/preflight',
      ),
    enabled: lens === 'dsm',
    staleTime: 15000,
    retry: false,
  });

  const [preflightBusy, setPreflightBusy] = useState(false);
  const runPreflight = useCallback(async () => {
    setPreflightBusy(true);
    try {
      const res = await apiPost<WorktreePreflightResponse>('/api/v5/worktrees/preflight', {
        project_dir: projectDir || undefined,
      });
      qc.setQueryData(['v5-worktree-preflight', projectDir], res);
      toast.success(
        res.status === 'conflict'
          ? tr(lang, `Speculative merge-tree detected ${res.total_conflicts} conflict(s)`, `预演合并检测到 ${res.total_conflicts} 处三方冲突`)
          : tr(lang, 'Speculative git merge-tree pre-flight clean', '推测性三方合入预检全部干净'),
      );
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setPreflightBusy(false);
    }
  }, [lang, projectDir, qc]);

  const effectiveTarget = useMemo(() => {
    if (blastTarget) return blastTarget;
    const list = (graphAssetsQuery.data?.assets || []).filter((a) => a.kind !== 'project');
    const score = (a: BlastAssetNode) => {
      const base = Number(a.pagerank || 0);
      const isSource = a.kind === 'module' && !/\.(test|spec)\./i.test(a.name) && !/^test\//i.test(a.ref_path || '');
      return (isSource ? 10 : 0) + base;
    };
    const sorted = [...list].sort((a, b) => score(b) - score(a));
    return sorted[0]?.ref_path || sorted[0]?.name || sorted[0]?.asset_id || '';
  }, [blastTarget, graphAssetsQuery.data?.assets]);

  const blastQuery = useQuery({
    queryKey: ['v5-blast-radius', projectDir, effectiveTarget],
    queryFn: () =>
      apiPost<BlastRadiusResponse>('/api/graph/blast-radius', {
        target_assets: [effectiveTarget],
        max_depth: 2,
      }),
    enabled: lens === 'blast' && Boolean(effectiveTarget),
    retry: false,
  });

  const handleForkTask = useCallback(
    async (taskId: string) => {
      try {
        const res = await apiPost<{ task?: { task_id?: string; member?: string } }>('/api/v4/trace-replay/fork', {
          source_task_id: taskId,
          from_step: 'topology',
        });
        toast.success(tr(lang, 'Checkpoint forked into parallel worktree', '已从拓扑节点创建并行工作树分支'));
        if (res?.task?.task_id) {
          onSelectEntity({ kind: 'task', id: res.task.task_id, member: res.task.member });
        }
        onRefresh();
      } catch (err) {
        toast.error(String((err as Error).message || err));
      }
    },
    [lang, onRefresh, onSelectEntity],
  );

  // Compute Worker Dagre coordinates for either Live Topology or 1-2 Hop Blast Radius lens
  const activeGraphSource = useMemo(() => {
    if (lens === 'blast' && blastQuery.data) {
      const b = blastQuery.data;
      const gNodes: Array<{ id: string; kind: SpatialNodeData['kind']; label: string; status: string; meta: Record<string, unknown> }> = [];
      const gEdges: Array<{ id: string; source: string; target: string; kind: string; label?: string; animated?: boolean }> = [];
      const target = b.targets[0];
      if (target) {
        const tId = `blast:target:${target.asset_id}`;
        gNodes.push({ id: tId, kind: 'blast_target', label: target.name, status: b.blast_risk_level, meta: { ref_path: target.ref_path, nodeId: tId } });
        for (const d of (b.direct_dependents || []).slice(0, 40)) {
          const id = `blast:d1:${d.asset_id}`;
          gNodes.push({ id, kind: 'blast_dep', label: d.name, status: '1-hop', meta: { ref_path: d.ref_path, nodeId: id } });
          gEdges.push({ id: `e:${tId}:${id}`, source: tId, target: id, kind: 'handoff', animated: true });
        }
        const firstHopId = (b.direct_dependents || [])[0] ? `blast:d1:${b.direct_dependents[0].asset_id}` : tId;
        for (const t of (b.transitive_dependents || []).slice(0, 40)) {
          const id = `blast:d2:${t.asset_id}`;
          gNodes.push({ id, kind: 'blast_dep', label: t.name, status: '2-hop', meta: { ref_path: t.ref_path, nodeId: id } });
          gEdges.push({ id: `e:${firstHopId}:${id}`, source: firstHopId, target: id, kind: 'depends_on' });
        }
        for (const ep of (b.affected_endpoints || []).slice(0, 20)) {
          const id = `blast:ep:${ep.asset_id}`;
          gNodes.push({ id, kind: 'blast_endpoint', label: ep.name, status: 'endpoint', meta: { ref_path: ep.ref_path, nodeId: id } });
          gEdges.push({ id: `e:${tId}:${id}`, source: tId, target: id, kind: 'handoff' });
        }
        for (const tb of (b.affected_tables || []).slice(0, 20)) {
          const id = `blast:tbl:${tb.asset_id}`;
          gNodes.push({ id, kind: 'blast_table', label: tb.name, status: 'table', meta: { ref_path: tb.ref_path, nodeId: id } });
          gEdges.push({ id: `e:${tId}:${id}`, source: tId, target: id, kind: 'locks_path' });
        }
        for (const ts of (b.required_tests || []).slice(0, 25)) {
          if (ts.asset_id === target.asset_id) continue;
          const id = `blast:tst:${ts.asset_id}`;
          gNodes.push({ id, kind: 'blast_test', label: ts.name, status: 'test', meta: { ref_path: ts.ref_path, nodeId: id } });
          gEdges.push({ id: `e:${tId}:${id}`, source: tId, target: id, kind: 'edits_worktree' });
        }
      }
      return { nodes: gNodes.slice(0, 150), edges: gEdges };
    }

    const src = stressEnabled ? buildStressTopology(topology) : topology;
    const rawNodes = (src?.nodes || []).slice(0, 150).map((n) => ({
      id: n.id,
      kind: n.kind as SpatialNodeData['kind'],
      label: n.label,
      status: n.status,
      meta: { ...n.meta, nodeId: n.id },
    }));
    const rawEdges = (src?.edges || []).map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      kind: e.kind as V5EdgeKind,
      label: e.label,
      animated: e.animated,
    }));
    return { nodes: rawNodes, edges: rawEdges };
  }, [lens, blastQuery.data, topology, stressEnabled]);

  useEffect(() => {
    if (lens === 'dsm') return;
    let cancelled = false;
    const pinnedNodes = (lens === 'topology' && !stressEnabled ? layoutQuery.data?.layout?.pinnedNodes : undefined) || {};
    computeElkLayout({
      nodes: activeGraphSource.nodes.map((n) => ({ id: n.id, width: 220, height: 92 })),
      edges: activeGraphSource.edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
      direction: 'RIGHT',
      pinnedNodes,
    }).then((res) => {
      if (cancelled) return;
      setElkMeta({ source: res.source, durationMs: res.durationMs });
      const rfNodes: Node<SpatialNodeData>[] = activeGraphSource.nodes.map((n, idx) => {
        const pos = res.positions[n.id] || { x: (idx % 4) * 260, y: Math.floor(idx / 4) * 120 };
        const isSelected =
          (selectedEntity?.kind === 'task' && n.id === `task:${selectedEntity.id}`)
          || (selectedEntity?.kind === 'agent' && n.id === `agent:${selectedEntity.member}`)
          || (selectedEntity?.kind === 'worktree' && n.id === `worktree:${selectedEntity.taskId}`);
        return {
          id: n.id,
          type: 'spatialCard',
          position: pos,
          data: {
            kind: n.kind,
            label: n.label,
            status: n.status,
            meta: n.meta,
            lod,
            lang,
            selected: isSelected,
            onForkTask: n.kind === 'task' ? handleForkTask : undefined,
          },
        };
      });
      const rfEdges: Edge[] = activeGraphSource.edges.map((e) => {
        const tone = edgeStroke(e.kind);
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          label: lod === 'micro' ? (e.label || e.kind) : undefined,
          animated: Boolean(e.animated),
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
          style: { stroke: tone.stroke, strokeWidth: 1.6, strokeDasharray: tone.dashed },
          labelStyle: { fontSize: 10, fill: 'var(--text-muted)' },
        };
      });
      setNodes(rfNodes);
      setEdges(rfEdges);
    });
    return () => {
      cancelled = true;
    };
  }, [lens, activeGraphSource, layoutQuery.data, lod, lang, selectedEntity, stressEnabled, handleForkTask, setNodes, setEdges]);

  const handleNodeDragStop = useCallback(
    async (_evt: unknown, node: Node<SpatialNodeData>) => {
      if (lens !== 'topology' || stressEnabled) return;
      const existingPins = layoutQuery.data?.layout?.pinnedNodes || {};
      const nextPins = {
        ...existingPins,
        [node.id]: { x: Math.round(node.position.x), y: Math.round(node.position.y) },
      };
      try {
        await apiPut('/api/v5/ui-layout', {
          scope: layoutScope,
          layout: { ...(layoutQuery.data?.layout || {}), pinnedNodes: nextPins },
        });
        qc.invalidateQueries({ queryKey: ['v5-ui-layout', layoutScope] });
      } catch (err) {
        toast.error(String((err as Error).message || err));
      }
    },
    [lens, stressEnabled, layoutQuery.data, layoutScope, qc],
  );

  const handleResetPins = useCallback(async () => {
    try {
      await apiPut('/api/v5/ui-layout', {
        scope: layoutScope,
        layout: { pinnedNodes: {} },
      });
      qc.invalidateQueries({ queryKey: ['v5-ui-layout', layoutScope] });
      toast.success(tr(lang, 'Layout pins cleared', '已重置画布节点固定坐标'));
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  }, [lang, layoutScope, qc]);

  const handleConnect = useCallback(
    async (conn: Connection) => {
      if (lens !== 'topology' || !conn.source || !conn.target) return;
      if (!conn.source.startsWith('task:') || !conn.target.startsWith('task:')) {
        toast.info(tr(lang, 'Only task -> task dependency edges can be saved', '目前仅支持连接任务节点建立 DAG 依赖边'));
        return;
      }
      const upstreamId = conn.source.slice('task:'.length);
      const downstreamId = conn.target.slice('task:'.length);
      const curUpstream = edges
        .filter((e) => e.target === conn.target && e.source.startsWith('task:'))
        .map((e) => e.source.slice('task:'.length));
      const nextDeps = [...new Set([...curUpstream, upstreamId])];
      try {
        await apiPost('/api/tasks/dependencies', { task_id: downstreamId, depends_on: nextDeps });
        toast.success(tr(lang, 'Task dependency persisted', '任务依赖关系已写入图谱'));
        onRefresh();
      } catch (err) {
        toast.error(String((err as Error).message || err));
      }
    },
    [lens, edges, lang, onRefresh],
  );

  const handleNodeClick = useCallback(
    (_evt: React.MouseEvent, node: Node<SpatialNodeData>) => {
      const id = node.id;
      if (id.startsWith('task:')) {
        onSelectEntity({ kind: 'task', id: id.slice('task:'.length) });
      } else if (id.startsWith('agent:')) {
        const m = id.slice('agent:'.length);
        onSelectEntity({
          kind: 'agent',
          id: m,
          member: m,
          taskId: typeof node.data.meta?.primary_task_id === 'string' ? node.data.meta.primary_task_id : undefined,
        });
      } else if (id.startsWith('worktree:')) {
        onSelectEntity({ kind: 'worktree', id: id.slice('worktree:'.length), taskId: id.slice('worktree:'.length) });
      } else if (id.startsWith('gate:')) {
        const taskId = typeof node.data.meta?.task_id === 'string' ? node.data.meta.task_id : undefined;
        onSelectEntity({ kind: 'gate', id, taskId });
      }
    },
    [onSelectEntity],
  );

  const dsmWorktrees = collisionsQuery.data?.worktrees || [];
  const dsmCollisions = collisionsQuery.data?.collisions || [];
  const dsmHealth = archHealthQuery.data;
  const dsmPreflight = preflightQuery.data;

  return (
    <div className="workbench-pane h-full flex flex-col overflow-hidden" data-testid="spatial-canvas-stage">
      {/* Lens Header Toolbar */}
      <div className="px-3 py-2 hairline-b flex flex-wrap items-center justify-between gap-2 shrink-0 bg-[var(--bg-solid)]">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="inline-flex items-center p-0.5 rounded-md subtle-band border border-[var(--border-hairline)]" role="tablist" aria-label={tr(lang, 'Topology lens', '空间拓扑视角')}>
            {([
              { id: 'topology', icon: Network, label: tr(lang, 'Live Topology', '活跃拓扑') },
              { id: 'blast', icon: Layers, label: tr(lang, 'Blast Radius', '爆炸半径') },
              { id: 'dsm', icon: Grid2x2, label: tr(lang, 'Collision DSM', '碰撞矩阵') },
            ] as const).map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={lens === item.id}
                  data-lens-tab={item.id}
                  onClick={() => setLens(item.id)}
                  className={`btn-press inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] ${
                    lens === item.id ? 'bg-[var(--bg-solid)] text-[var(--text-primary)] font-semibold shadow-xs' : 'text-[var(--text-muted)]'
                  }`}
                >
                  <Icon className="w-3 h-3" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>

          {lens !== 'dsm' && (
            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
              Dagre {elkMeta.source} ({elkMeta.durationMs}ms) | LOD {lod}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {lens === 'blast' && (graphAssetsQuery.data?.assets || []).length > 0 && (
            <select
              aria-label="Blast target asset"
              value={effectiveTarget}
              onChange={(e) => setBlastTarget(e.target.value)}
              className="px-2 py-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-subtle)] font-mono text-[11px] max-w-[200px]"
            >
              {(graphAssetsQuery.data?.assets || []).slice(0, 60).map((a) => (
                <option key={a.asset_id} value={a.ref_path || a.name}>
                  {a.ref_path || a.name}
                </option>
              ))}
            </select>
          )}

          {lens === 'topology' && (
            <>
              <button
                type="button"
                data-action="stress-test"
                onClick={() => setStressEnabled((v) => !v)}
                className={`btn-press inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] ${
                  stressEnabled ? 'sky-btn' : 'ghost-btn'
                }`}
              >
                <Sparkles className="w-3 h-3" />
                {stressEnabled ? tr(lang, '50+ Stress On', '50 节点压测中') : tr(lang, '50+ Stress', '50 节点压测')}
              </button>
              <button
                type="button"
                data-action="reset-elk-layout"
                onClick={handleResetPins}
                className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded ghost-btn text-[11px]"
              >
                <RotateCcw className="w-3 h-3" />
                {tr(lang, 'Reset Layout', '重排坐标')}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => onRefresh()}
            className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded ghost-btn text-[11px]"
          >
            <RefreshCw className="w-3 h-3" />
            {tr(lang, 'Refresh', '刷新')}
          </button>

          <button
            type="button"
            onClick={onBackToDiff}
            className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded ghost-btn text-[11px]"
          >
            <GitBranch className="w-3 h-3" />
            {tr(lang, 'Diff Stage', '返回 Diff')}
          </button>
        </div>
      </div>

      {/* Blast Risk Summary Strip */}
      {lens === 'blast' && blastQuery.data && (
        <div className="px-3 py-1.5 hairline-b bg-[var(--bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
          <div className="flex items-center gap-2 font-mono">
            <span
              className={`px-1.5 py-0.5 rounded uppercase font-semibold ${
                blastQuery.data.blast_risk_level === 'critical' || blastQuery.data.blast_risk_level === 'high'
                  ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]'
                  : 'bg-[var(--status-info-bg)] text-[var(--status-info)]'
              }`}
            >
              Risk {blastQuery.data.blast_risk_level}
            </span>
            <span>{blastQuery.data.total_impacted} impacted</span>
            <span>|</span>
            <span>{blastQuery.data.affected_endpoints.length} endpoints</span>
            <span>|</span>
            <span>{blastQuery.data.affected_tables.length} tables</span>
            <span>|</span>
            <span>{blastQuery.data.required_tests.length} tests</span>
          </div>
          {blastQuery.data.truncated && (
            <span className="text-[var(--status-warn)] font-mono">capped at 150 nodes</span>
          )}
        </div>
      )}

      {/* Main Spatial Area */}
      {lens === 'dsm' ? (
        <div className="flex-1 min-h-0 overflow-auto p-4 space-y-4 text-xs" data-testid="dsm-matrix-panel">
          <div className="border border-[var(--border-hairline)] rounded-lg overflow-hidden">
            <div className="px-3 py-2 hairline-b bg-[var(--bg-subtle)] font-semibold flex items-center justify-between">
              <span>{tr(lang, 'Worktree Touch & Collision Matrix (DSM)', '并行分支文件与语义碰撞矩阵')}</span>
              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                {dsmWorktrees.length} active worktrees | {dsmCollisions.length} collisions
              </span>
            </div>
            {dsmWorktrees.length === 0 ? (
              <div className="p-4 text-[var(--text-muted)]">{tr(lang, 'No active worktrees to cross-check.', '暂无活跃工作分支可矩阵对比。')}</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left font-mono text-[11px]">
                  <thead>
                    <tr className="hairline-b text-[var(--text-muted)]">
                      <th className="py-2 px-3">{tr(lang, 'Branch', '工作分支')}</th>
                      <th className="py-2 px-3">{tr(lang, 'Owner', '成员')}</th>
                      <th className="py-2 px-3">{tr(lang, 'Touched Files', '涉及文件')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-hairline)]">
                    {dsmWorktrees.map((w) => (
                      <tr key={w.task_id} className="hover:bg-[var(--bg-hover)]">
                        <td className="py-2 px-3 text-[var(--text-primary)]">{w.branch_name}</td>
                        <td className="py-2 px-3 text-[var(--text-secondary)]">{w.member}</td>
                        <td className="py-2 px-3 text-[var(--text-muted)]">
                          {(w.touched_files || []).join(', ') || tr(lang, 'clean', '无直接改文件')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {dsmCollisions.length > 0 && (
            <div className="p-3 rounded-lg bg-[var(--status-err-bg)] border border-[var(--status-err)]/30 space-y-1.5">
              <div className="flex items-center gap-1.5 font-semibold text-[var(--status-err)]">
                <AlertTriangle className="w-4 h-4" />
                <span>{tr(lang, 'Semantic / Direct Branch Collisions', '检测到潜在跨分支语义碰撞')}</span>
              </div>
              {dsmCollisions.map((col, idx) => (
                <div key={idx} className="font-mono text-[11px] text-[var(--text-primary)]">
                  [{col.severity}] {col.worktree_a.branch_name} ({col.worktree_a.member}) {'<->'} {col.worktree_b.branch_name} ({col.worktree_b.member})
                  {(col.semantic_links || []).map((s) => ` | ${s.file_a} <-> ${s.file_b}`).join('')}
                </div>
              ))}
            </div>
          )}

          {/* Speculative git merge-tree Pre-Flight Panel (BG-6) */}
          <div className="border border-[var(--border-hairline)] rounded-lg overflow-hidden" data-testid="preflight-merge-tree-panel">
            <div className="px-3 py-2 hairline-b bg-[var(--bg-subtle)] flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold">
                <span>{tr(lang, 'Speculative git merge-tree Pre-Flight', '无副作用推测性 git merge-tree 冲突预检')}</span>
                {dsmPreflight && (
                  <span
                    className={`font-mono text-[10px] px-1.5 py-0.5 rounded uppercase ${
                      dsmPreflight.status === 'conflict'
                        ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]'
                        : 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'
                    }`}
                    data-preflight-status={dsmPreflight.status}
                  >
                    {dsmPreflight.status === 'conflict'
                      ? tr(lang, `CONFLICT (${dsmPreflight.total_conflicts})`, `发现冲突 (${dsmPreflight.total_conflicts})`)
                      : tr(lang, 'CLEAN', '无冲突')}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {dsmPreflight && (
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    {dsmPreflight.worktrees_checked} worktrees | {dsmPreflight.pairs_checked} pairs checked
                  </span>
                )}
                <button
                  type="button"
                  data-action="run-preflight"
                  disabled={preflightBusy}
                  onClick={runPreflight}
                  className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded ghost-btn text-[11px]"
                >
                  <Play className="w-3 h-3" />
                  {preflightBusy ? tr(lang, 'Checking...', '预演中...') : tr(lang, 'Run Pre-Flight', '执行预演合入')}
                </button>
              </div>
            </div>
            <div className="p-3 space-y-2">
              {!dsmPreflight ? (
                <div className="text-[var(--text-muted)]">{tr(lang, 'Running speculative 3-way merge check...', '正在运行推测性三方合入检查...')}</div>
              ) : dsmPreflight.total_conflicts === 0 ? (
                <div className="text-[var(--status-ok)] font-mono text-[11px]">
                  {tr(lang, 'Zero git merge-tree 3-way or uncommitted file conflicts across active branches.', '所有活跃分支三方预演合入与未提交修改均无文件交叠冲突。')}
                </div>
              ) : (
                <div className="space-y-1.5">
                  {dsmPreflight.base_conflicts.map((bc) => (
                    <div key={`base:${bc.task_id}`} className="p-2 rounded bg-[var(--status-err-bg)] border border-[var(--status-err)]/25 font-mono text-[11px]">
                      <span className="font-semibold text-[var(--status-err)]">[BASE CONFLICT]</span> {bc.branch_name} ({bc.member}) vs {bc.base_ref}: {bc.conflict_files.join(', ') || bc.error}
                    </div>
                  ))}
                  {dsmPreflight.pair_conflicts.map((pc, idx) => (
                    <div key={`pair:${idx}`} className="p-2 rounded bg-[var(--status-err-bg)] border border-[var(--status-err)]/25 font-mono text-[11px]" data-preflight-conflict={pc.kind}>
                      <span className="font-semibold text-[var(--status-err)]">[{pc.kind.toUpperCase()}]</span>{' '}
                      {pc.worktree_a.branch_name} ({pc.worktree_a.member}) {'<->'} {pc.worktree_b.branch_name} ({pc.worktree_b.member})
                      {pc.conflict_files.length > 0 && ` | files: ${pc.conflict_files.join(', ')}`}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {dsmHealth && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="p-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
                <div className="text-[var(--text-muted)]">{tr(lang, 'Circular Imports', '循环依赖数')}</div>
                <div className="text-lg font-mono font-semibold mt-0.5">{dsmHealth.circular_count || 0}</div>
              </div>
              <div className="p-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
                <div className="text-[var(--text-muted)]">{tr(lang, 'Complexity Hotspots', '复杂度热点')}</div>
                <div className="text-lg font-mono font-semibold mt-0.5">{(dsmHealth.hotspots || []).length}</div>
              </div>
              <div className="p-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
                <div className="text-[var(--text-muted)]">{tr(lang, 'God Modules', '高扇出核心模块')}</div>
                <div className="text-lg font-mono font-semibold mt-0.5">{(dsmHealth.god_modules || []).length}</div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex-1 min-h-0 w-full relative">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeDragStop={handleNodeDragStop}
            onConnect={handleConnect}
            onNodeClick={handleNodeClick}
            nodeTypes={NODE_TYPES}
            onlyRenderVisibleElements={true}
            fitView
            colorMode={theme === 'dark' ? 'dark' : 'light'}
            minZoom={0.25}
            maxZoom={2}
          >
            <Background gap={22} size={1} />
            <Controls showInteractive={false} />
            <MiniMap zoomable pannable className="!w-[120px] !h-[78px]" />
          </ReactFlow>
        </div>
      )}
    </div>
  );
}

export default function SpatialTopologyLens(props: SpatialTopologyLensProps) {
  return (
    <ReactFlowProvider>
      <SpatialTopologyInner {...props} />
    </ReactFlowProvider>
  );
}
