import { lazy, useEffect, useMemo, useState } from 'react';
import { PanelLeft, ShieldAlert } from 'lucide-react';
import { Group, Panel, Separator, useDefaultLayout, usePanelRef } from 'react-resizable-panels';
import { useShallow } from 'zustand/react/shallow';
import { AttentionRail } from '../components/AttentionRail';
import { ContextualInspector } from '../components/ContextualInspector';
import { DiffReviewPane, type DiffWorktreeOption } from '../components/DiffReviewPane';
import { LazyPane, PanelSkeleton } from '../components/ErrorBoundary';
import { LiveConsoleDock } from '../components/LiveConsoleDock';
import { OnboardingLaunchpad } from '../components/OnboardingLaunchpad';
import { TelemetryStrip } from '../components/TelemetryStrip';
import { TabBar } from '../components/ui';
import { isStaticDemoMode } from '../lib/api';
import { usePollingResource } from '../lib/hooks';
import { type Lang, tr, type ViewId } from '../lib/i18n';
import type { MemberStatus, ReviewInbox, TaskRow, V5TopologyPayload } from '../lib/types';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';

const SpatialTopologyLens = lazy(() => import('../components/SpatialTopologyLens'));

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 768 : false));
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => setIsMobile(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  return isMobile;
}

function usePanelCollapseSync(ref: ReturnType<typeof usePanelRef>, collapsed: boolean) {
  useEffect(() => {
    const p = ref.current;
    if (!p) return;
    if (collapsed && !p.isCollapsed()) p.collapse();
    if (!collapsed && p.isCollapsed()) p.expand();
  }, [collapsed, ref]);
}

export function TodayView({ lang, theme, overview, overviewLoading = false, overviewError = false, inbox, projectDir, onRefresh, onOpenDispatch }: {
  lang: Lang;
  theme: 'dark' | 'light';
  overview: Record<string, unknown>;
  overviewLoading?: boolean;
  overviewError?: boolean;
  inbox: ReviewInbox | undefined;
  projectDir: string;
  onRefresh: () => void;
  onOpenTask: (taskId: string) => void;
  onOpenDispatch: () => void;
  onNavigate: (view: ViewId) => void;
}) {
  const isMobile = useIsMobileViewport();
  const [mobilePane, setMobilePane] = useState<'rail' | 'diff' | 'logs' | 'inspector'>('diff');
  const wb = useWorkbenchStore(useShallow((s) => ({ stageMode: s.stageMode, setStageMode: s.setStageMode, bottomOpen: s.bottomOpen, setBottomOpen: s.setBottomOpen, railCollapsed: s.railCollapsed, setRailCollapsed: s.setRailCollapsed, selectedEntity: s.selectedEntity, selectEntity: s.selectEntity })));

  const railRef = usePanelRef();
  const consoleRef = usePanelRef();
  const storage = typeof window !== 'undefined' ? window.localStorage : undefined;
  const hLayout = useDefaultLayout({ id: 'ch-v5-workbench-h', panelIds: ['rail', 'center', 'inspector'], storage });
  const vLayout = useDefaultLayout({ id: 'ch-v5-workbench-v', panelIds: ['stage', 'console'], storage });
  usePanelCollapseSync(railRef, wb.railCollapsed);
  usePanelCollapseSync(consoleRef, !wb.bottomOpen);

  const topologyQ = usePollingResource<V5TopologyPayload>(['v5-topology', projectDir], projectDir ? `/api/v5/topology?project_dir=${encodeURIComponent(projectDir)}` : '/api/v5/topology', { staleTime: 15000, retry: false });
  const topology = topologyQ.data;
  const members = useMemo(() => (Array.isArray(overview.members) ? overview.members : []) as MemberStatus[], [overview.members]);
  const tasks = useMemo(() => {
    const all = (Array.isArray(overview.tasks) ? overview.tasks : []) as TaskRow[];
    return projectDir ? all.filter((t) => (t.project_dir || '').toLowerCase() === projectDir.toLowerCase()) : all;
  }, [overview.tasks, projectDir]);

  const worktrees = useMemo<DiffWorktreeOption[]>(() => {
    const seen = new Map<string, DiffWorktreeOption>();
    for (const n of topology?.nodes || []) {
      if (n.kind === 'worktree' && typeof n.meta?.task_id === 'string') {
        seen.set(n.meta.task_id, { task_id: n.meta.task_id, member: String(n.meta.member || 'agent'), branch_name: String(n.meta.branch_name || n.label || n.meta.task_id), verify_status: typeof n.meta.verify_status === 'string' ? n.meta.verify_status : 'pending' });
      }
    }
    for (const w of Array.isArray(overview.worktrees) ? (overview.worktrees as Array<Record<string, unknown>>) : []) {
      if (typeof w.task_id === 'string' && w.state !== 'cleaned' && !seen.has(w.task_id)) {
        seen.set(w.task_id, { task_id: w.task_id, member: String(w.member || 'agent'), branch_name: String(w.branch_name || w.task_id), verify_status: typeof w.verify_status === 'string' ? w.verify_status : 'pending' });
      }
    }
    return [...seen.values()];
  }, [topology?.nodes, overview.worktrees]);

  const activeTaskId = useMemo<string | null>(() => {
    const ent = wb.selectedEntity;
    if (ent?.kind === 'task') return ent.id;
    if (ent?.kind === 'worktree') return ent.taskId;
    if (ent && 'taskId' in ent && ent.taskId) return ent.taskId;
    return worktrees[0]?.task_id || inbox?.p0?.find((p) => Boolean(p.task_id))?.task_id || tasks[0]?.task_id || null;
  }, [wb.selectedEntity, worktrees, inbox?.p0, tasks]);

  const refreshWithTopo = () => {
    topologyQ.refetch();
    onRefresh();
  };

  const isDemo = isStaticDemoMode();
  const centerStage = wb.stageMode === 'canvas' ? (
    <LazyPane lang={lang} label={tr(lang, 'Spatial Topology Lens', '空间拓扑视图')} height="100%">
      <SpatialTopologyLens lang={lang} theme={theme} projectDir={projectDir} topology={topology} selectedEntity={wb.selectedEntity} onSelectEntity={wb.selectEntity} onBackToDiff={() => wb.setStageMode('workbench')} onRefresh={refreshWithTopo} />
    </LazyPane>
  ) : !isDemo && overviewLoading && tasks.length === 0 && worktrees.length === 0 ? (
    <PanelSkeleton height="100%" lang={lang} />
  ) : !isDemo && !overviewLoading && !overviewError && tasks.length === 0 && worktrees.length === 0 ? (
    <OnboardingLaunchpad lang={lang} onRefresh={refreshWithTopo} onOpenDispatch={onOpenDispatch} onOpenTopology={() => wb.setStageMode('canvas')} />
  ) : (
    <DiffReviewPane taskId={activeTaskId} lang={lang} theme={theme} worktrees={worktrees} onSelectWorktree={(wtId) => wb.selectEntity({ kind: 'worktree', id: wtId, taskId: wtId })} onOpenTopology={() => wb.setStageMode('canvas')} onRefresh={refreshWithTopo} />
  );

  const inspectorEl = <ContextualInspector lang={lang} selectedEntity={wb.selectedEntity} activeTaskId={activeTaskId} tasks={tasks} members={members} topology={topology} inbox={inbox} onRefresh={onRefresh} onOpenDispatch={onOpenDispatch} />;

  if (isMobile) {
    return (
      <div className="flex flex-col min-h-[calc(100dvh-100px)] bg-[var(--bg-solid)]">
        <TelemetryStrip lang={lang} overview={overview} topology={topology} />
        <div className="px-2 py-1.5 hairline-b flex items-center justify-between gap-1 overflow-x-auto bg-[var(--bg-solid)]">
          <TabBar items={[{ id: 'rail' as const, label: tr(lang, 'Inbox', '收件箱') }, { id: 'diff' as const, label: tr(lang, 'Diff', '代码评审') }, { id: 'logs' as const, label: tr(lang, 'Logs', '实时日志') }, { id: 'inspector' as const, label: tr(lang, 'Inspect', '详情控制') }]} value={mobilePane} onChange={setMobilePane} ariaLabel={tr(lang, 'Workbench panes', '工作台面板')} variant="compact" />
          <button type="button" onClick={() => wb.setStageMode(wb.stageMode === 'canvas' ? 'workbench' : 'canvas')} className="px-2 py-1 rounded-md ghost-btn text-[11px] shrink-0">
            {wb.stageMode === 'canvas' ? tr(lang, 'Diff', '评审') : tr(lang, 'Graph', '拓扑')}
          </button>
        </div>
        <div className="flex-1 min-h-0">
          {mobilePane === 'rail' && (
            <AttentionRail
              lang={lang}
              inbox={inbox}
              members={members}
              topology={topology}
              worktrees={worktrees}
              tasks={tasks}
              selectedEntity={wb.selectedEntity}
              onSelectEntity={(ent) => {
                wb.selectEntity(ent);
                setMobilePane('diff');
              }}
              onRefresh={onRefresh}
            />
          )}
          {mobilePane === 'diff' && <div className="h-[65vh]">{centerStage}</div>}
          {mobilePane === 'logs' && <div className="h-[65vh]"><LiveConsoleDock lang={lang} taskId={activeTaskId} onSelectTask={(tid) => wb.selectEntity({ kind: 'task', id: tid })} /></div>}
          {mobilePane === 'inspector' && inspectorEl}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 h-full w-full flex flex-col overflow-hidden" data-testid="docked-workbench">
      {wb.railCollapsed && (
        <div className="px-2 py-1 hairline-b bg-[var(--bg-solid)] flex items-center gap-2 text-[11px] shrink-0">
          <button type="button" onClick={() => wb.setRailCollapsed(false)} className="btn-press inline-flex items-center gap-1 px-2 py-0.5 rounded ghost-btn">
            <PanelLeft className="w-3 h-3" /><span>{tr(lang, 'Show Rail (Ctrl+B)', '展开收件箱 (Ctrl+B)')}</span>
          </button>
          {(inbox?.counts?.p0 || 0) > 0 && <span className="inline-flex items-center gap-1 text-[var(--status-err)]"><ShieldAlert className="w-3 h-3" />{inbox!.counts.p0} P0</span>}
        </div>
      )}
      <div className="flex-1 min-h-0 w-full">
        <Group id="ch-v5-workbench-h" orientation="horizontal" defaultLayout={hLayout.defaultLayout} onLayoutChanged={hLayout.onLayoutChanged} className="h-full w-full">
          <Panel id="rail" panelRef={railRef} defaultSize="22%" minSize="15%" maxSize="35%" collapsible collapsedSize="0%" className="min-w-0 h-full overflow-hidden">
            <AttentionRail lang={lang} inbox={inbox} members={members} topology={topology} worktrees={worktrees} tasks={tasks} selectedEntity={wb.selectedEntity} onSelectEntity={wb.selectEntity} onRefresh={onRefresh} />
          </Panel>
          <Separator />
          <Panel id="center" defaultSize="54%" minSize="32%" className="min-w-0 h-full overflow-hidden flex flex-col">
            <TelemetryStrip lang={lang} overview={overview} topology={topology} />
            <div className="flex-1 min-h-0">
              <Group id="ch-v5-workbench-v" orientation="vertical" defaultLayout={vLayout.defaultLayout} onLayoutChanged={vLayout.onLayoutChanged} className="h-full w-full">
                <Panel id="stage" defaultSize="72%" minSize="38%" className="min-h-0 overflow-hidden">{centerStage}</Panel>
                <Separator />
                <Panel id="console" panelRef={consoleRef} defaultSize="28%" minSize="14%" maxSize="55%" collapsible collapsedSize="0%" className="min-h-0 overflow-hidden">
                  <LiveConsoleDock lang={lang} taskId={activeTaskId} onSelectTask={(tid) => wb.selectEntity({ kind: 'task', id: tid })} onCollapse={() => wb.setBottomOpen(false)} />
                </Panel>
              </Group>
            </div>
          </Panel>
          <Separator />
          <Panel id="inspector" defaultSize="24%" minSize="18%" maxSize="38%" collapsible collapsedSize="0%" className="min-w-0 h-full overflow-hidden">{inspectorEl}</Panel>
        </Group>
      </div>
    </div>
  );
}
