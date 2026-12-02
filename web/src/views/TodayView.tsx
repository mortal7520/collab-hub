import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PanelLeft, ShieldAlert } from 'lucide-react';
import { Group, Panel, Separator, useDefaultLayout, usePanelRef } from 'react-resizable-panels';
import { useShallow } from 'zustand/react/shallow';
import { AttentionRail } from '../components/AttentionRail';
import { ContextualInspector } from '../components/ContextualInspector';
import { DiffReviewPane, type DiffWorktreeOption } from '../components/DiffReviewPane';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { LiveConsoleDock } from '../components/LiveConsoleDock';
import { OnboardingLaunchpad } from '../components/OnboardingLaunchpad';
import { TelemetryStrip } from '../components/TelemetryStrip';
import { apiGet, isStaticDemoMode } from '../lib/api';
import { Lang, tr, ViewId } from '../lib/i18n';
import type { MemberStatus, ReviewInbox, TaskRow, V5TopologyPayload } from '../lib/types';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';

const SpatialTopologyLens = lazy(() => import('../components/SpatialTopologyLens'));

interface TodayViewProps {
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
}

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );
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

export function TodayView({
  lang,
  theme,
  overview,
  overviewLoading = false,
  overviewError = false,
  inbox,
  projectDir,
  onRefresh,
  onOpenDispatch,
}: TodayViewProps) {
  const isMobile = useIsMobileViewport();
  const [mobilePane, setMobilePane] = useState<'rail' | 'diff' | 'logs' | 'inspector'>('diff');

  const {
    stageMode,
    setStageMode,
    bottomOpen,
    setBottomOpen,
    railCollapsed,
    setRailCollapsed,
    inspectorCollapsed,
    selectedEntity,
    selectEntity,
  } = useWorkbenchStore(
    useShallow((s) => ({
      stageMode: s.stageMode,
      setStageMode: s.setStageMode,
      bottomOpen: s.bottomOpen,
      setBottomOpen: s.setBottomOpen,
      railCollapsed: s.railCollapsed,
      setRailCollapsed: s.setRailCollapsed,
      inspectorCollapsed: s.inspectorCollapsed,
      selectedEntity: s.selectedEntity,
      selectEntity: s.selectEntity,
    })),
  );

  const railRef = usePanelRef();
  const consoleRef = usePanelRef();
  const inspectorRef = usePanelRef();

  const hLayout = useDefaultLayout({
    id: 'ch-v5-workbench-h',
    panelIds: ['rail', 'center', 'inspector'],
    storage: typeof window !== 'undefined' ? window.localStorage : undefined,
  });

  const vLayout = useDefaultLayout({
    id: 'ch-v5-workbench-v',
    panelIds: ['stage', 'console'],
    storage: typeof window !== 'undefined' ? window.localStorage : undefined,
  });

  useEffect(() => {
    const p = railRef.current;
    if (!p) return;
    if (railCollapsed && !p.isCollapsed()) p.collapse();
    if (!railCollapsed && p.isCollapsed()) p.expand();
  }, [railCollapsed, railRef]);

  useEffect(() => {
    const p = consoleRef.current;
    if (!p) return;
    if (!bottomOpen && !p.isCollapsed()) p.collapse();
    if (bottomOpen && p.isCollapsed()) p.expand();
  }, [bottomOpen, consoleRef]);

  useEffect(() => {
    const p = inspectorRef.current;
    if (!p) return;
    if (inspectorCollapsed && !p.isCollapsed()) p.collapse();
    if (!inspectorCollapsed && p.isCollapsed()) p.expand();
  }, [inspectorCollapsed, inspectorRef]);

  const topologyQuery = useQuery({
    queryKey: ['v5-topology', projectDir],
    queryFn: () =>
      apiGet<V5TopologyPayload>(
        projectDir ? `/api/v5/topology?project_dir=${encodeURIComponent(projectDir)}` : '/api/v5/topology',
      ),
    staleTime: 15000,
    retry: false,
  });

  const topology = topologyQuery.data;
  const members = useMemo(
    () => (Array.isArray(overview.members) ? overview.members : []) as MemberStatus[],
    [overview.members],
  );
  const allTasks = useMemo(
    () => (Array.isArray(overview.tasks) ? overview.tasks : []) as TaskRow[],
    [overview.tasks],
  );
  const tasks = useMemo(() => {
    if (!projectDir) return allTasks;
    const norm = projectDir.toLowerCase();
    return allTasks.filter((t) => (t.project_dir || '').toLowerCase() === norm);
  }, [allTasks, projectDir]);

  const worktrees = useMemo<DiffWorktreeOption[]>(() => {
    const seen = new Map<string, DiffWorktreeOption>();
    for (const n of topology?.nodes || []) {
      if (n.kind === 'worktree' && typeof n.meta?.task_id === 'string') {
        seen.set(n.meta.task_id, {
          task_id: n.meta.task_id,
          member: String(n.meta.member || 'agent'),
          branch_name: String(n.meta.branch_name || n.label || n.meta.task_id),
          verify_status: typeof n.meta.verify_status === 'string' ? n.meta.verify_status : 'pending',
        });
      }
    }
    const ovWt = Array.isArray(overview.worktrees) ? (overview.worktrees as Array<Record<string, unknown>>) : [];
    for (const w of ovWt) {
      if (typeof w.task_id === 'string' && w.state !== 'cleaned' && !seen.has(w.task_id)) {
        seen.set(w.task_id, {
          task_id: w.task_id,
          member: String(w.member || 'agent'),
          branch_name: String(w.branch_name || w.task_id),
          verify_status: typeof w.verify_status === 'string' ? w.verify_status : 'pending',
        });
      }
    }
    return [...seen.values()];
  }, [topology?.nodes, overview.worktrees]);

  const activeTaskId = useMemo<string | null>(() => {
    if (selectedEntity?.kind === 'task') return selectedEntity.id;
    if (selectedEntity?.kind === 'worktree') return selectedEntity.taskId;
    if (selectedEntity && 'taskId' in selectedEntity && selectedEntity.taskId) return selectedEntity.taskId;
    if (worktrees[0]?.task_id) return worktrees[0].task_id;
    const p0Task = inbox?.p0?.find((p) => Boolean(p.task_id))?.task_id;
    if (p0Task) return p0Task;
    return tasks[0]?.task_id || null;
  }, [selectedEntity, worktrees, inbox?.p0, tasks]);

  const isDemo = isStaticDemoMode();

  const renderCenterStage = () => {
    if (stageMode === 'canvas') {
      return (
        <ErrorBoundary lang={lang} fallbackLabel={tr(lang, 'Spatial Topology Lens', '空间拓扑视图')}>
          <Suspense fallback={<PanelSkeleton height="100%" lang={lang} />}>
            <SpatialTopologyLens
              lang={lang}
              theme={theme}
              projectDir={projectDir}
              topology={topology}
              selectedEntity={selectedEntity}
              onSelectEntity={selectEntity}
              onBackToDiff={() => setStageMode('workbench')}
              onRefresh={() => {
                topologyQuery.refetch();
                onRefresh();
              }}
            />
          </Suspense>
        </ErrorBoundary>
      );
    }

    if (!isDemo && overviewLoading && tasks.length === 0 && worktrees.length === 0) {
      return <PanelSkeleton height="100%" lang={lang} />;
    }

    if (!isDemo && !overviewLoading && !overviewError && tasks.length === 0 && worktrees.length === 0) {
      return (
        <OnboardingLaunchpad
          lang={lang}
          onRefresh={() => {
            topologyQuery.refetch();
            onRefresh();
          }}
          onOpenDispatch={onOpenDispatch}
          onOpenTopology={() => setStageMode('canvas')}
        />
      );
    }

    return (
      <DiffReviewPane
        taskId={activeTaskId}
        lang={lang}
        theme={theme}
        worktrees={worktrees}
        onSelectWorktree={(wtId) => selectEntity({ kind: 'worktree', id: wtId, taskId: wtId })}
        onOpenTopology={() => setStageMode('canvas')}
        onRefresh={() => {
          topologyQuery.refetch();
          onRefresh();
        }}
      />
    );
  };

  if (isMobile) {
    const mobileTabs: Array<{ id: typeof mobilePane; label: string }> = [
      { id: 'rail', label: tr(lang, 'Inbox', '收件箱') },
      { id: 'diff', label: tr(lang, 'Diff', '代码评审') },
      { id: 'logs', label: tr(lang, 'Logs', '实时日志') },
      { id: 'inspector', label: tr(lang, 'Inspect', '详情控制') },
    ];
    return (
      <div className="flex flex-col min-h-[calc(100dvh-100px)] bg-[var(--bg-solid)]">
        <TelemetryStrip lang={lang} overview={overview} topology={topology} />
        <div className="px-2 py-1.5 hairline-b flex items-center justify-between gap-1 overflow-x-auto bg-[var(--bg-solid)]">
          <div className="flex items-center gap-1" role="tablist" aria-label={tr(lang, 'Workbench panes', '工作台面板')}>
            {mobileTabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={mobilePane === t.id}
                onClick={() => setMobilePane(t.id)}
                className={`px-2.5 py-1 rounded-md text-xs shrink-0 ${
                  mobilePane === t.id ? 'bg-[var(--bg-active)] text-[var(--text-primary)] font-semibold' : 'text-[var(--text-secondary)]'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setStageMode(stageMode === 'canvas' ? 'workbench' : 'canvas')}
            className="px-2 py-1 rounded-md ghost-btn text-[11px] shrink-0"
          >
            {stageMode === 'canvas' ? tr(lang, 'Diff', '评审') : tr(lang, 'Graph', '拓扑')}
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
              selectedEntity={selectedEntity}
              onSelectEntity={(ent) => {
                selectEntity(ent);
                setMobilePane('diff');
              }}
              onRefresh={onRefresh}
            />
          )}
          {mobilePane === 'diff' && <div className="h-[65vh]">{renderCenterStage()}</div>}
          {mobilePane === 'logs' && (
            <div className="h-[65vh]">
              <LiveConsoleDock
                lang={lang}
                taskId={activeTaskId}
                onSelectTask={(tid) => selectEntity({ kind: 'task', id: tid })}
              />
            </div>
          )}
          {mobilePane === 'inspector' && (
            <ContextualInspector
              lang={lang}
              selectedEntity={selectedEntity}
              activeTaskId={activeTaskId}
              tasks={tasks}
              members={members}
              topology={topology}
              inbox={inbox}
              onRefresh={onRefresh}
              onOpenDispatch={onOpenDispatch}
            />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 h-full w-full flex flex-col overflow-hidden" data-testid="docked-workbench">
      {railCollapsed && (
        <div className="px-2 py-1 hairline-b bg-[var(--bg-solid)] flex items-center gap-2 text-[11px] shrink-0">
          <button
            type="button"
            onClick={() => setRailCollapsed(false)}
            className="btn-press inline-flex items-center gap-1 px-2 py-0.5 rounded ghost-btn"
          >
            <PanelLeft className="w-3 h-3" />
            <span>{tr(lang, 'Show Rail (Ctrl+B)', '展开收件箱 (Ctrl+B)')}</span>
          </button>
          {(inbox?.counts?.p0 || 0) > 0 && (
            <span className="inline-flex items-center gap-1 text-[var(--status-err)]">
              <ShieldAlert className="w-3 h-3" />
              {inbox!.counts.p0} P0
            </span>
          )}
        </div>
      )}

      <div className="flex-1 min-h-0 w-full">
        <Group
          id="ch-v5-workbench-h"
          orientation="horizontal"
          defaultLayout={hLayout.defaultLayout}
          onLayoutChanged={hLayout.onLayoutChanged}
          className="h-full w-full"
        >
          <Panel
            id="rail"
            panelRef={railRef}
            defaultSize="22%"
            minSize="15%"
            maxSize="35%"
            collapsible
            collapsedSize="0%"
            className="min-w-0 h-full overflow-hidden"
          >
            <AttentionRail
              lang={lang}
              inbox={inbox}
              members={members}
              topology={topology}
              worktrees={worktrees}
              tasks={tasks}
              selectedEntity={selectedEntity}
              onSelectEntity={selectEntity}
              onRefresh={onRefresh}
            />
          </Panel>

          <Separator />

          <Panel id="center" defaultSize="54%" minSize="32%" className="min-w-0 h-full overflow-hidden flex flex-col">
            <TelemetryStrip lang={lang} overview={overview} topology={topology} />
            <div className="flex-1 min-h-0">
              <Group
                id="ch-v5-workbench-v"
                orientation="vertical"
                defaultLayout={vLayout.defaultLayout}
                onLayoutChanged={vLayout.onLayoutChanged}
                className="h-full w-full"
              >
                <Panel id="stage" defaultSize="72%" minSize="38%" className="min-h-0 overflow-hidden">
                  {renderCenterStage()}
                </Panel>

                <Separator />

                <Panel
                  id="console"
                  panelRef={consoleRef}
                  defaultSize="28%"
                  minSize="14%"
                  maxSize="55%"
                  collapsible
                  collapsedSize="0%"
                  className="min-h-0 overflow-hidden"
                >
                  <LiveConsoleDock
                    lang={lang}
                    taskId={activeTaskId}
                    onSelectTask={(tid) => selectEntity({ kind: 'task', id: tid })}
                    onCollapse={() => setBottomOpen(false)}
                  />
                </Panel>
              </Group>
            </div>
          </Panel>

          <Separator />

          <Panel
            id="inspector"
            panelRef={inspectorRef}
            defaultSize="24%"
            minSize="18%"
            maxSize="38%"
            collapsible
            collapsedSize="0%"
            className="min-w-0 h-full overflow-hidden"
          >
            <ContextualInspector
              lang={lang}
              selectedEntity={selectedEntity}
              activeTaskId={activeTaskId}
              tasks={tasks}
              members={members}
              topology={topology}
              inbox={inbox}
              onRefresh={onRefresh}
              onOpenDispatch={onOpenDispatch}
            />
          </Panel>
        </Group>
      </div>
    </div>
  );
}
