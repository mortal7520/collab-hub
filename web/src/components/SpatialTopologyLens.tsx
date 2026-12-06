import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState, useStore, type Connection, type Edge, type Node, type NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { AlertTriangle, Bot, GitBranch, Grid2x2, Layers, Lock, Network, Play, RefreshCw, RotateCcw, ShieldAlert, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { ActionButton, Badge, DataTable, Panel, StatTile, TabBar } from './ui';
import { apiPost, apiPut } from '../lib/api';
import { computeElkLayout } from '../lib/elkClient';
import { stopAnd, useApiAction, usePollingResource } from '../lib/hooks';
import { formatStateLabel, type Lang, tr } from '../lib/i18n';
import type { ArchHealthResponse, BlastAssetNode, BlastRadiusResponse, UiLayoutPayload, V5EdgeKind, V5NodeKind, V5TopologyNode, V5TopologyPayload, WorktreePreflightResponse } from '../lib/types';
import type { SelectedEntity } from '../stores/useWorkbenchStore';

type SemanticLod = 'macro' | 'standard' | 'micro';
type LensMode = 'topology' | 'blast' | 'dsm';
type SpatialKind = V5NodeKind | 'blast_target' | 'blast_dep' | 'blast_endpoint' | 'blast_table' | 'blast_test';

interface SpatialNodeData extends Record<string, unknown> {
  kind: SpatialKind;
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
    const next: SemanticLod = cur === 'macro'
      ? (zoom >= 1.18 ? 'micro' : zoom >= 0.62 ? 'standard' : 'macro')
      : cur === 'standard'
        ? (zoom < 0.54 ? 'macro' : zoom >= 1.18 ? 'micro' : 'standard')
        : (zoom < 0.54 ? 'macro' : zoom < 1.08 ? 'standard' : 'micro');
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
  if (['failed', 'needs_input', 'approval', 'blocked'].includes(s) || kind === 'gate') return 'border-[var(--status-err)]/70';
  return ['running', 'working', 'passed'].includes(s) ? 'border-[var(--status-ok)]/60' : 'border-[var(--border-strong)]';
}

function kindIcon(kind: SpatialKind) {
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
  const [stepsTotal, stepsDone, stepsErr] = [Number(meta?.steps_total || 0), Number(meta?.steps_done || 0), Number(meta?.steps_errors || 0)];
  const pct = stepsTotal > 0 ? Math.min(100, Math.round((stepsDone / stepsTotal) * 100)) : 0;

  return (
    <div data-spatial-node={meta?.nodeId ? String(meta.nodeId) : undefined} data-lod={lod} className={`min-w-[185px] max-w-[235px] rounded-lg px-2.5 py-2 bg-[var(--bg-solid)] border text-[var(--text-primary)] shadow-xs transition-colors ${statusBorder(kind, status, selected)}`}>
      <Handle type="target" position={Position.Left} className="!w-2 !h-2 !bg-[var(--sky-accent)] !border !border-[var(--bg-solid)]" />
      <div className="flex items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1.5 min-w-0">{kindIcon(kind)}<span className="font-mono text-[10px] uppercase text-[var(--text-muted)] truncate">{kind}</span></span>
        <Badge mono className="px-1.5 py-0.5 shrink-0">{formatStateLabel(lang, status)}</Badge>
      </div>
      <div className="mt-1 text-[12px] font-semibold leading-snug truncate">{label}</div>
      {lod !== 'macro' && (
        <div className="mt-1 space-y-1">
          {(member || branch) && <div className="font-mono text-[10px] text-[var(--text-muted)] truncate">{[member, branch].filter(Boolean).join(' | ')}</div>}
          {kind === 'task' && stepsTotal > 0 && (
            <div className="space-y-0.5">
              <div className="flex items-center justify-between font-mono text-[9px] text-[var(--text-muted)]">
                <span>{stepsDone}/{stepsTotal} steps</span>
                {stepsErr > 0 && <span className="text-[var(--status-err)]">{stepsErr} err</span>}
              </div>
              <div className="h-1 w-full rounded bg-[var(--bg-subtle)] overflow-hidden">
                <div className={`h-full ${stepsErr > 0 ? 'bg-[var(--status-warn)]' : 'bg-[var(--status-ok)]'}`} style={{ width: `${pct}%` }} />
              </div>
            </div>
          )}
        </div>
      )}
      {lod === 'micro' && (
        <div className="mt-1.5 pt-1 border-t border-[var(--border-hairline)] flex items-center justify-between gap-1.5 text-[10px] font-mono text-[var(--text-muted)]">
          <span className="truncate">{String(meta?.latest_step_summary || meta?.detail || meta?.ref_path || taskId || kind)}</span>
          {kind === 'task' && taskId && onForkTask && (
            <button type="button" onClick={stopAnd(() => onForkTask(taskId))} className="px-1.5 py-0.5 rounded ghost-btn text-[10px] text-[var(--sky-accent)] shrink-0">Fork</button>
          )}
        </div>
      )}
      <Handle type="source" position={Position.Right} className="!w-2 !h-2 !bg-[var(--sky-accent)] !border !border-[var(--bg-solid)]" />
    </div>
  );
});

const ERR_ITEM = 'p-2 rounded bg-[var(--status-err-bg)] border border-[var(--status-err)]/25 font-mono text-[11px]';
const NODE_TYPES = { spatialCard: SpatialNodeCard };
const edgeStroke = (kind: string) =>
  kind === 'semantic_collision' || kind === 'blocked_by_gate'
    ? { stroke: 'var(--status-err)', dashed: '5 4' }
    : kind === 'handoff'
      ? { stroke: 'var(--sky-accent)' }
      : kind === 'depends_on'
        ? { stroke: 'var(--text-primary)' }
        : { stroke: 'var(--border-strong)' };

function buildStressTopology(base: V5TopologyPayload | undefined): V5TopologyPayload {
  const nodes: V5TopologyNode[] = [...(base?.nodes || [])];
  const edges = [...(base?.edges || [])];
  for (let i = 1; i <= 42; i += 1) {
    const id = `task:stress_${i}`;
    nodes.push({ id, kind: 'task', label: `Stress worker task #${i}`, status: i % 5 === 0 ? 'completed' : 'running', meta: { task_id: `stress_${i}`, member: i % 2 === 0 ? 'codex' : 'claude', steps_total: 5, steps_done: (i % 5) + 1, steps_errors: 0 } });
    edges.push({ id: `stress-edge-${i}`, kind: i % 2 === 0 ? 'depends_on' : 'assigned_to', source: i > 1 ? `task:stress_${i - 1}` : 'agent:codex', target: id, animated: i % 5 !== 0 });
  }
  return { cursor: base?.cursor || 'stress', generated_at: new Date().toISOString(), project_dir: base?.project_dir || null, batch_id: base?.batch_id || null, summary: { nodes_count: nodes.length, edges_count: edges.length, agents_total: 5, agents_ready: 5, blocking_gates: 0, active_worktrees: 2, collisions_count: 1 }, nodes, edges };
}

function buildBlastGraph(b: BlastRadiusResponse) {
  const gNodes: Array<{ id: string; kind: SpatialKind; label: string; status: string; meta: Record<string, unknown> }> = [];
  const gEdges: Array<{ id: string; source: string; target: string; kind: string; label?: string; animated?: boolean }> = [];
  const target = b.targets[0];
  if (!target) return { nodes: gNodes, edges: gEdges };
  const tId = `blast:target:${target.asset_id}`;
  const firstHopId = b.direct_dependents?.[0] ? `blast:d1:${b.direct_dependents[0].asset_id}` : tId;
  gNodes.push({ id: tId, kind: 'blast_target', label: target.name, status: b.blast_risk_level, meta: { ref_path: target.ref_path, nodeId: tId } });
  const groups: Array<[BlastAssetNode[], string, SpatialKind, string, string, string, number, boolean?]> = [
    [b.direct_dependents || [], 'd1', 'blast_dep', '1-hop', tId, 'handoff', 40, true],
    [b.transitive_dependents || [], 'd2', 'blast_dep', '2-hop', firstHopId, 'depends_on', 40],
    [b.affected_endpoints || [], 'ep', 'blast_endpoint', 'endpoint', tId, 'handoff', 20],
    [b.affected_tables || [], 'tbl', 'blast_table', 'table', tId, 'locks_path', 20],
    [(b.required_tests || []).filter((ts) => ts.asset_id !== target.asset_id), 'tst', 'blast_test', 'test', tId, 'edits_worktree', 25],
  ];
  for (const [list, pfx, kind, status, fromId, eKind, cap, animated] of groups) {
    for (const item of list.slice(0, cap)) {
      const id = `blast:${pfx}:${item.asset_id}`;
      gNodes.push({ id, kind, label: item.name, status, meta: { ref_path: item.ref_path, nodeId: id } });
      gEdges.push({ id: `e:${fromId}:${id}`, source: fromId, target: id, kind: eKind, animated });
    }
  }
  return { nodes: gNodes.slice(0, 150), edges: gEdges };
}

function SpatialTopologyInner({ lang, theme, projectDir, topology, selectedEntity, onSelectEntity, onBackToDiff, onRefresh }: SpatialTopologyLensProps) {
  const qc = useQueryClient();
  const lod = useSemanticZoomLod();
  const { busyKey, run } = useApiAction();
  const [lens, setLens] = useState<LensMode>('topology');
  const [stressEnabled, setStressEnabled] = useState(false);
  const [elkMeta, setElkMeta] = useState({ source: 'worker', durationMs: 0 });
  const [blastTarget, setBlastTarget] = useState('');
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<SpatialNodeData>>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  const layoutScope = useMemo(() => `topology:${projectDir ? projectDir.replace(/[^a-zA-Z0-9._:/-]/g, '_').slice(0, 64) : 'global'}`, [projectDir]);
  const qsProj = projectDir ? `?project_dir=${encodeURIComponent(projectDir)}` : '';

  const layoutQ = usePollingResource<UiLayoutPayload>(['v5-ui-layout', layoutScope], `/api/v5/ui-layout?scope=${encodeURIComponent(layoutScope)}`, { staleTime: 30000, retry: false });
  const graphAssetsQ = usePollingResource<{ assets?: BlastAssetNode[] }>(['v5-blast-assets', projectDir], '/api/graph/overview', { enabled: lens === 'blast', staleTime: 60000, retry: false });
  const collisionsQ = usePollingResource<{
    worktrees?: Array<{ task_id: string; member: string; branch_name: string; touched_files?: string[] }>;
    collisions?: Array<{ severity: string; kind: string; worktree_a: { branch_name: string; member: string }; worktree_b: { branch_name: string; member: string }; semantic_links?: Array<{ file_a: string; file_b: string }> }>;
  }>(['v4-collisions', projectDir], `/api/v4/worktrees/collisions${qsProj}`, { enabled: lens === 'dsm', retry: false });
  const preflightQ = usePollingResource<WorktreePreflightResponse>(['v5-worktree-preflight', projectDir], `/api/v5/worktrees/preflight${qsProj}`, { enabled: lens === 'dsm', staleTime: 15000, retry: false });
  const archHealthQ = useQuery({ queryKey: ['v5-arch-health', projectDir], queryFn: () => apiPost<ArchHealthResponse>('/api/graph/arch-health', { project_dir: projectDir || undefined }), enabled: lens === 'dsm', staleTime: 30000, retry: false });

  const effectiveTarget = useMemo(() => {
    if (blastTarget) return blastTarget;
    const score = (a: BlastAssetNode) => (a.kind === 'module' && !/\.(test|spec)\./i.test(a.name) && !/^test\//i.test(a.ref_path || '') ? 10 : 0) + Number(a.pagerank || 0);
    const best = [...(graphAssetsQ.data?.assets || []).filter((a) => a.kind !== 'project')].sort((a, b) => score(b) - score(a))[0];
    return best?.ref_path || best?.name || best?.asset_id || '';
  }, [blastTarget, graphAssetsQ.data?.assets]);

  const blastQ = useQuery({ queryKey: ['v5-blast-radius', projectDir, effectiveTarget], queryFn: () => apiPost<BlastRadiusResponse>('/api/graph/blast-radius', { target_assets: [effectiveTarget], max_depth: 2 }), enabled: lens === 'blast' && Boolean(effectiveTarget), retry: false });

  const runPreflight = () =>
    run(() => apiPost<WorktreePreflightResponse>('/api/v5/worktrees/preflight', { project_dir: projectDir || undefined }), {
      key: 'preflight',
      success: (res) => (res.status === 'conflict' ? tr(lang, `Speculative merge-tree detected ${res.total_conflicts} conflict(s)`, `预演合并检测到 ${res.total_conflicts} 处三方冲突`) : tr(lang, 'Speculative git merge-tree pre-flight clean', '推测性三方合入预检全部干净')),
      onSuccess: (res) => qc.setQueryData(['v5-worktree-preflight', projectDir], res),
    });

  const handleForkTask = useCallback(
    (taskId: string) => {
      void run(() => apiPost<{ task?: { task_id?: string; member?: string } }>('/api/v4/trace-replay/fork', { source_task_id: taskId, from_step: 'topology' }), {
        key: `fork:${taskId}`,
        success: tr(lang, 'Checkpoint forked into parallel worktree', '已从拓扑节点创建并行工作树分支'),
        onSuccess: (res) => {
          if (res?.task?.task_id) onSelectEntity({ kind: 'task', id: res.task.task_id, member: res.task.member });
          onRefresh();
        },
      });
    },
    [lang, onRefresh, onSelectEntity, run],
  );

  const activeGraphSource = useMemo(() => {
    if (lens === 'blast' && blastQ.data) return buildBlastGraph(blastQ.data);
    const src = stressEnabled ? buildStressTopology(topology) : topology;
    return {
      nodes: (src?.nodes || []).slice(0, 150).map((n) => ({ id: n.id, kind: n.kind as SpatialKind, label: n.label, status: n.status, meta: { ...n.meta, nodeId: n.id } })),
      edges: (src?.edges || []).map((e) => ({ ...e, kind: e.kind as V5EdgeKind })),
    };
  }, [lens, blastQ.data, topology, stressEnabled]);

  useEffect(() => {
    if (lens === 'dsm') return;
    let cancelled = false;
    const pinnedNodes = (lens === 'topology' && !stressEnabled ? layoutQ.data?.layout?.pinnedNodes : undefined) || {};
    computeElkLayout({
      nodes: activeGraphSource.nodes.map((n) => ({ id: n.id, width: 220, height: 92 })),
      edges: activeGraphSource.edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
      direction: 'RIGHT',
      pinnedNodes,
    }).then((res) => {
      if (cancelled) return;
      setElkMeta({ source: res.source, durationMs: res.durationMs });
      setNodes(activeGraphSource.nodes.map((n, idx) => ({
        id: n.id, type: 'spatialCard', position: res.positions[n.id] || { x: (idx % 4) * 260, y: Math.floor(idx / 4) * 120 },
        data: {
          kind: n.kind, label: n.label, status: n.status, meta: n.meta, lod, lang,
          selected: (selectedEntity?.kind === 'task' && n.id === `task:${selectedEntity.id}`) || (selectedEntity?.kind === 'agent' && n.id === `agent:${selectedEntity.member}`) || (selectedEntity?.kind === 'worktree' && n.id === `worktree:${selectedEntity.taskId}`),
          onForkTask: n.kind === 'task' ? handleForkTask : undefined,
        },
      })));
      setEdges(activeGraphSource.edges.map((e) => {
        const tone = edgeStroke(e.kind);
        return { id: e.id, source: e.source, target: e.target, label: lod === 'micro' ? (e.label || e.kind) : undefined, animated: Boolean(e.animated), markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 }, style: { stroke: tone.stroke, strokeWidth: 1.6, strokeDasharray: tone.dashed }, labelStyle: { fontSize: 10, fill: 'var(--text-muted)' } };
      }));
    });
    return () => { cancelled = true; };
  }, [lens, activeGraphSource, layoutQ.data, lod, lang, selectedEntity, stressEnabled, handleForkTask, setNodes, setEdges]);

  const handleNodeDragStop = useCallback(
    (_evt: unknown, node: Node<SpatialNodeData>) => {
      if (lens !== 'topology' || stressEnabled) return;
      const nextPins = { ...(layoutQ.data?.layout?.pinnedNodes || {}), [node.id]: { x: Math.round(node.position.x), y: Math.round(node.position.y) } };
      void run(() => apiPut('/api/v5/ui-layout', { scope: layoutScope, layout: { ...(layoutQ.data?.layout || {}), pinnedNodes: nextPins } }), { key: 'pin', onSuccess: () => qc.invalidateQueries({ queryKey: ['v5-ui-layout', layoutScope] }) });
    },
    [lens, stressEnabled, layoutQ.data, layoutScope, qc, run],
  );

  const handleConnect = useCallback(
    (conn: Connection) => {
      if (lens !== 'topology' || !conn.source || !conn.target) return;
      if (!conn.source.startsWith('task:') || !conn.target.startsWith('task:')) {
        toast.info(tr(lang, 'Only task -> task dependency edges can be saved', '目前仅支持连接任务节点建立 DAG 依赖边'));
        return;
      }
      const nextDeps = [...new Set([...edges.filter((e) => e.target === conn.target && e.source.startsWith('task:')).map((e) => e.source.slice(5)), conn.source.slice(5)])];
      void run(() => apiPost('/api/tasks/dependencies', { task_id: conn.target.slice(5), depends_on: nextDeps }), { key: 'connect', success: tr(lang, 'Task dependency persisted', '任务依赖关系已写入图谱'), onSuccess: onRefresh });
    },
    [lens, edges, lang, onRefresh, run],
  );

  const handleNodeClick = useCallback(
    (_evt: React.MouseEvent, node: Node<SpatialNodeData>) => {
      const id = node.id;
      if (id.startsWith('task:')) onSelectEntity({ kind: 'task', id: id.slice(5) });
      else if (id.startsWith('agent:')) onSelectEntity({ kind: 'agent', id: id.slice(6), member: id.slice(6), taskId: typeof node.data.meta?.primary_task_id === 'string' ? node.data.meta.primary_task_id : undefined });
      else if (id.startsWith('worktree:')) onSelectEntity({ kind: 'worktree', id: id.slice(9), taskId: id.slice(9) });
      else if (id.startsWith('gate:')) onSelectEntity({ kind: 'gate', id, taskId: typeof node.data.meta?.task_id === 'string' ? node.data.meta.task_id : undefined });
    },
    [onSelectEntity],
  );

  const dsmWorktrees = collisionsQ.data?.worktrees || [];
  const dsmCollisions = collisionsQ.data?.collisions || [];
  const dsmHealth = archHealthQ.data;
  const dsmPreflight = preflightQ.data;

  const lensTabs = [
    { id: 'topology' as LensMode, icon: Network, label: tr(lang, 'Live Topology', '活跃拓扑') },
    { id: 'blast' as LensMode, icon: Layers, label: tr(lang, 'Blast Radius', '爆炸半径') },
    { id: 'dsm' as LensMode, icon: Grid2x2, label: tr(lang, 'Collision DSM', '碰撞矩阵') },
  ];

  return (
    <div className="workbench-pane h-full flex flex-col overflow-hidden" data-testid="spatial-canvas-stage">
      <div className="px-3 py-2 hairline-b flex flex-wrap items-center justify-between gap-2 shrink-0 bg-[var(--bg-solid)]">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <TabBar items={lensTabs} value={lens} onChange={setLens} ariaLabel={tr(lang, 'Topology lens', '空间拓扑视角')} variant="segment" dataAttr="data-lens-tab" />
          {lens !== 'dsm' && <Badge mono>Dagre {elkMeta.source} ({elkMeta.durationMs}ms) | LOD {lod}</Badge>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {lens === 'blast' && (graphAssetsQ.data?.assets || []).length > 0 && (
            <select aria-label="Blast target asset" value={effectiveTarget} onChange={(e) => setBlastTarget(e.target.value)} className="px-2 py-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-subtle)] font-mono text-[11px] max-w-[200px]">
              {(graphAssetsQ.data?.assets || []).slice(0, 60).map((a) => <option key={a.asset_id} value={a.ref_path || a.name}>{a.ref_path || a.name}</option>)}
            </select>
          )}
          {lens === 'topology' && (
            <>
              <ActionButton variant={stressEnabled ? 'sky' : 'ghost'} size="xs" data-action="stress-test" icon={<Sparkles className="w-3 h-3" />} onClick={() => setStressEnabled((v) => !v)}>
                {stressEnabled ? tr(lang, '50+ Stress On', '50 节点压测中') : tr(lang, '50+ Stress', '50 节点压测')}
              </ActionButton>
              <ActionButton variant="ghost" size="xs" data-action="reset-elk-layout" icon={<RotateCcw className="w-3 h-3" />} onClick={() => run(() => apiPut('/api/v5/ui-layout', { scope: layoutScope, layout: { pinnedNodes: {} } }), { key: 'reset', success: tr(lang, 'Layout pins cleared', '已重置画布节点固定坐标'), onSuccess: () => qc.invalidateQueries({ queryKey: ['v5-ui-layout', layoutScope] }) })}>
                {tr(lang, 'Reset Layout', '重排坐标')}
              </ActionButton>
            </>
          )}
          <ActionButton variant="ghost" size="xs" icon={<RefreshCw className="w-3 h-3" />} onClick={onRefresh}>{tr(lang, 'Refresh', '刷新')}</ActionButton>
          <ActionButton variant="ghost" size="xs" icon={<GitBranch className="w-3 h-3" />} onClick={onBackToDiff}>{tr(lang, 'Diff Stage', '返回 Diff')}</ActionButton>
        </div>
      </div>

      {lens === 'blast' && blastQ.data && (
        <div className="px-3 py-1.5 hairline-b bg-[var(--bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0 font-mono">
          <div className="flex items-center gap-2">
            <Badge tone={['critical', 'high'].includes(blastQ.data.blast_risk_level) ? 'err' : 'info'} mono className="uppercase">Risk {blastQ.data.blast_risk_level}</Badge>
            <span>{blastQ.data.total_impacted} impacted | {blastQ.data.affected_endpoints.length} endpoints | {blastQ.data.affected_tables.length} tables | {blastQ.data.required_tests.length} tests</span>
          </div>
          {blastQ.data.truncated && <span className="text-[var(--status-warn)]">capped at 150 nodes</span>}
        </div>
      )}

      {lens === 'dsm' ? (
        <div className="flex-1 min-h-0 overflow-auto p-4 space-y-4 text-xs" data-testid="dsm-matrix-panel">
          <Panel padded={false} title={tr(lang, 'Worktree Touch & Collision Matrix (DSM)', '并行分支文件与语义碰撞矩阵')} right={<span className="font-mono text-[10px] text-[var(--text-muted)]">{dsmWorktrees.length} active worktrees | {dsmCollisions.length} collisions</span>}>
            <DataTable
              tableClass="font-mono text-[11px]"
              headers={[{ label: tr(lang, 'Branch', '工作分支') }, { label: tr(lang, 'Owner', '成员') }, { label: tr(lang, 'Touched Files', '涉及文件') }]}
              isEmpty={dsmWorktrees.length === 0}
              empty={tr(lang, 'No active worktrees to cross-check.', '暂无活跃工作分支可矩阵对比。')}
            >
              {dsmWorktrees.map((w) => (
                <tr key={w.task_id} className="hover:bg-[var(--bg-hover)]">
                  <td className="py-2 px-3 text-[var(--text-primary)]">{w.branch_name}</td>
                  <td className="py-2 px-3 text-[var(--text-secondary)]">{w.member}</td>
                  <td className="py-2 px-3 text-[var(--text-muted)]">{(w.touched_files || []).join(', ') || tr(lang, 'clean', '无直接改文件')}</td>
                </tr>
              ))}
            </DataTable>
          </Panel>

          {dsmCollisions.length > 0 && (
            <div className="p-3 rounded-lg bg-[var(--status-err-bg)] border border-[var(--status-err)]/30 space-y-1.5">
              <div className="flex items-center gap-1.5 font-semibold text-[var(--status-err)]"><AlertTriangle className="w-4 h-4" /><span>{tr(lang, 'Semantic / Direct Branch Collisions', '检测到潜在跨分支语义碰撞')}</span></div>
              {dsmCollisions.map((col, idx) => (
                <div key={idx} className="font-mono text-[11px] text-[var(--text-primary)]">
                  [{col.severity}] {col.worktree_a.branch_name} ({col.worktree_a.member}) {'<->'} {col.worktree_b.branch_name} ({col.worktree_b.member})
                  {(col.semantic_links || []).map((s) => ` | ${s.file_a} <-> ${s.file_b}`).join('')}
                </div>
              ))}
            </div>
          )}

          <Panel
            data-testid="preflight-merge-tree-panel"
            title={
              <span className="inline-flex items-center gap-2">
                <span>{tr(lang, 'Speculative git merge-tree Pre-Flight', '无副作用推测性 git merge-tree 冲突预检')}</span>
                {dsmPreflight && (
                  <Badge tone={dsmPreflight.status === 'conflict' ? 'err' : 'ok'} mono className="uppercase" data-preflight-status={dsmPreflight.status}>
                    {dsmPreflight.status === 'conflict' ? tr(lang, `CONFLICT (${dsmPreflight.total_conflicts})`, `发现冲突 (${dsmPreflight.total_conflicts})`) : tr(lang, 'CLEAN', '无冲突')}
                  </Badge>
                )}
              </span>
            }
            right={
              <>
                {dsmPreflight && <span className="font-mono text-[10px] text-[var(--text-muted)]">{dsmPreflight.worktrees_checked} worktrees | {dsmPreflight.pairs_checked} pairs checked</span>}
                <ActionButton variant="ghost" size="xs" data-action="run-preflight" busy={busyKey === 'preflight'} icon={<Play className="w-3 h-3" />} onClick={runPreflight}>
                  {busyKey === 'preflight' ? tr(lang, 'Checking...', '预演中...') : tr(lang, 'Run Pre-Flight', '执行预演合入')}
                </ActionButton>
              </>
            }
          >
            {!dsmPreflight ? (
              <div className="text-[var(--text-muted)]">{tr(lang, 'Running speculative 3-way merge check...', '正在运行推测性三方合入检查...')}</div>
            ) : dsmPreflight.total_conflicts === 0 ? (
              <div className="text-[var(--status-ok)] font-mono text-[11px]">{tr(lang, 'Zero git merge-tree 3-way or uncommitted file conflicts across active branches.', '所有活跃分支三方预演合入与未提交修改均无文件交叠冲突。')}</div>
            ) : (
              <div className="space-y-1.5">
                {dsmPreflight.base_conflicts.map((bc) => (
                  <div key={`base:${bc.task_id}`} className={ERR_ITEM}>
                    <span className="font-semibold text-[var(--status-err)]">[BASE CONFLICT]</span> {bc.branch_name} ({bc.member}) vs {bc.base_ref}: {bc.conflict_files.join(', ') || bc.error}
                  </div>
                ))}
                {dsmPreflight.pair_conflicts.map((pc, idx) => (
                  <div key={`pair:${idx}`} className={ERR_ITEM} data-preflight-conflict={pc.kind}>
                    <span className="font-semibold text-[var(--status-err)]">[{pc.kind.toUpperCase()}]</span> {pc.worktree_a.branch_name} ({pc.worktree_a.member}) {'<->'} {pc.worktree_b.branch_name} ({pc.worktree_b.member})
                    {pc.conflict_files.length > 0 && ` | files: ${pc.conflict_files.join(', ')}`}
                  </div>
                ))}
              </div>
            )}
          </Panel>

          {dsmHealth && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <StatTile compact label={tr(lang, 'Circular Imports', '循环依赖数')} value={dsmHealth.circular_count || 0} />
              <StatTile compact label={tr(lang, 'Complexity Hotspots', '复杂度热点')} value={(dsmHealth.hotspots || []).length} />
              <StatTile compact label={tr(lang, 'God Modules', '高扇出核心模块')} value={(dsmHealth.god_modules || []).length} />
            </div>
          )}
        </div>
      ) : (
        <div className="flex-1 min-h-0 w-full relative">
          <ReactFlow nodes={nodes} edges={edges} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onNodeDragStop={handleNodeDragStop} onConnect={handleConnect} onNodeClick={handleNodeClick} nodeTypes={NODE_TYPES} onlyRenderVisibleElements fitView colorMode={theme === 'dark' ? 'dark' : 'light'} minZoom={0.25} maxZoom={2}>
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
