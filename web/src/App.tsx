import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import { AppShell } from './components/AppShell';
import { CommandPalette } from './components/CommandPalette';
import { DispatchModal } from './components/DispatchModal';
import { TaskDrawer } from './components/TaskDrawer';
import { apiGet, apiPost, isStaticDemoMode, resetDemoSandbox } from './lib/api';
import { Lang, tr, VIEW_ORDER, ViewId } from './lib/i18n';
import { startWorkbenchSse } from './lib/sseClient';
import type { MemberStatus, ReviewInbox, TaskRow } from './lib/types';
import { useWorkbenchStore } from './stores/useWorkbenchStore';
import { TodayView } from './views/TodayView';

const TasksView = lazy(() => import('./views/TasksView').then((m) => ({ default: m.TasksView })));
const CodeView = lazy(() => import('./views/CodeView').then((m) => ({ default: m.CodeView })));
const GovernanceView = lazy(() => import('./views/GovernanceView'));
const StudioView = lazy(() => import('./views/StudioView').then((m) => ({ default: m.StudioView })));

const SHORTCUT_VIEWS: Record<string, ViewId> = {
  '1': 'today',
  '2': 'tasks',
  '3': 'code',
  '4': 'govern',
  '5': 'studio',
};

const LEGACY_HASH_MAP: Record<string, ViewId> = {
  overview: 'today',
  workbench: 'today',
  dag: 'tasks',
  rooms: 'tasks',
  graph: 'code',
  worktrees: 'code',
  governance: 'govern',
  fleet: 'govern',
  arena: 'govern',
  analytics: 'studio',
  mcphub: 'studio',
  skills: 'studio',
  system: 'studio',
};

function readInitialView(): ViewId {
  if (typeof window === 'undefined') return 'today';
  const hash = window.location.hash.replace(/^#\/?/, '').trim();
  if (VIEW_ORDER.includes(hash as ViewId)) return hash as ViewId;
  return LEGACY_HASH_MAP[hash] || 'today';
}

export function App() {
  const qc = useQueryClient();
  const demo = isStaticDemoMode();

  const [activeView, setActiveView] = useState<ViewId>(readInitialView);
  const [lang, setLang] = useState<Lang>(() => {
    try {
      if (typeof window !== 'undefined') {
        const qp = new URLSearchParams(window.location.search).get('lang')?.toLowerCase();
        if (qp === 'en' || qp === 'zh') return qp;
      }
      const saved = localStorage.getItem('collabhub-lang');
      if (saved === 'en' || saved === 'zh') return saved;
    } catch {
      /* storage unavailable */
    }
    if (typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('zh')) {
      return 'zh';
    }
    return 'en';
  });
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      if (typeof window !== 'undefined') {
        const qp = new URLSearchParams(window.location.search).get('theme');
        if (qp === 'dark' || qp === 'light') return qp;
      }
      const saved = localStorage.getItem('collabhub-v41-theme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      /* storage unavailable */
    }
    return 'light';
  });
  const [projectFilter, setProjectFilter] = useState('');
  const [cmdOpen, setCmdOpen] = useState(false);
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  const {
    stageMode,
    setStageMode,
    toggleStageMode,
    sseStatus,
    sseCursor,
    bottomOpen,
    toggleBottomOpen,
    railCollapsed,
    setRailCollapsed,
  } = useWorkbenchStore(
    useShallow((s) => ({
      stageMode: s.stageMode,
      setStageMode: s.setStageMode,
      toggleStageMode: s.toggleStageMode,
      sseStatus: s.sseStatus,
      sseCursor: s.sseCursor,
      bottomOpen: s.bottomOpen,
      toggleBottomOpen: s.toggleBottomOpen,
      railCollapsed: s.railCollapsed,
      setRailCollapsed: s.setRailCollapsed,
    })),
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('collabhub-v41-theme', theme);
    } catch {
      /* storage unavailable */
    }
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    document.title =
      lang === 'zh'
        ? 'CollabHub | 多 Agent 实时协同工作台'
        : 'CollabHub | Multi-Agent Engineering Workbench';
  }, [lang]);

  useEffect(() => {
    const syncFromHash = () => setActiveView(readInitialView());
    window.addEventListener('hashchange', syncFromHash);
    window.addEventListener('popstate', syncFromHash);
    return () => {
      window.removeEventListener('hashchange', syncFromHash);
      window.removeEventListener('popstate', syncFromHash);
    };
  }, []);

  const navigateView = useCallback((vid: ViewId) => {
    setActiveView(vid);
    try {
      const targetHash = `#${vid}`;
      if (window.location.hash !== targetHash) {
        window.history.pushState(null, '', targetHash);
      }
    } catch {
      /* history unavailable */
    }
  }, []);

  const toggleTheme = useCallback(() => {
    const root = document.documentElement;
    root.classList.add('theme-switching');
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        root.classList.remove('theme-switching');
      });
    });
  }, []);

  const toggleLang = useCallback(() => {
    setLang((prev) => {
      const next: Lang = prev === 'zh' ? 'en' : 'zh';
      try {
        localStorage.setItem('collabhub-lang', next);
      } catch {
        /* storage unavailable */
      }
      return next;
    });
  }, []);

  const overviewQuery = useQuery({
    queryKey: ['overview'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/overview'),
    refetchInterval: demo ? false : 30000,
  });

  const inboxQuery = useQuery({
    queryKey: ['v4-review-inbox', projectFilter],
    queryFn: () =>
      apiGet<ReviewInbox>(
        projectFilter ? `/api/v4/review-inbox?project_dir=${encodeURIComponent(projectFilter)}` : '/api/v4/review-inbox',
      ),
    refetchInterval: demo ? false : 30000,
  });

  const workspacesQuery = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => apiGet<{ projects?: Array<{ name: string; path: string }> }>('/api/workspaces'),
    staleTime: 60000,
  });

  const refreshAll = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['overview'] });
    qc.invalidateQueries({ queryKey: ['v4-review-inbox'] });
    qc.invalidateQueries({ queryKey: ['v4-collisions'] });
    qc.invalidateQueries({ queryKey: ['v5-topology'] });
    qc.invalidateQueries({ queryKey: ['v5-worktree-diff'] });
    qc.invalidateQueries({ queryKey: ['v5-worktree-file-diff'] });
    qc.invalidateQueries({ queryKey: ['worktree-comments'] });
    qc.invalidateQueries({ queryKey: ['task-steering'] });
  }, [qc]);

  useEffect(() => {
    return startWorkbenchSse(qc);
  }, [qc]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable;
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === 'g') {
          e.preventDefault();
          if (activeView !== 'today') {
            navigateView('today');
            setStageMode('canvas');
          } else {
            toggleStageMode();
          }
          return;
        }
        if (lower === 'b' && !isEditable) {
          e.preventDefault();
          setRailCollapsed(!railCollapsed);
          return;
        }
        if (lower === 'j' && !isEditable) {
          e.preventDefault();
          toggleBottomOpen();
          return;
        }
      }
      if (isEditable || e.metaKey || e.ctrlKey || e.altKey) return;
      if (SHORTCUT_VIEWS[e.key]) {
        e.preventDefault();
        navigateView(SHORTCUT_VIEWS[e.key]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeView, navigateView, railCollapsed, setRailCollapsed, setStageMode, toggleBottomOpen, toggleStageMode]);

  const overview = overviewQuery.data || {};
  const members = useMemo(
    () => (Array.isArray(overview.members) ? overview.members : []) as MemberStatus[],
    [overview.members],
  );
  const allTasks = useMemo(
    () => (Array.isArray(overview.tasks) ? overview.tasks : []) as TaskRow[],
    [overview.tasks],
  );
  const workspaces = useMemo(() => {
    const apiProjects = workspacesQuery.data?.projects;
    if (Array.isArray(apiProjects) && apiProjects.length > 0) return apiProjects;
    if (Array.isArray(overview.workspaces) && overview.workspaces.length > 0) {
      return overview.workspaces as Array<{ name: string; path: string }>;
    }
    const seen = new Map<string, string>();
    for (const t of allTasks) {
      if (t.project_dir) {
        const name = t.project_dir.split(/[\\/]/).filter(Boolean).pop() || t.project_dir;
        seen.set(t.project_dir, name);
      }
    }
    return [...seen.entries()].map(([p, name]) => ({ name, path: p }));
  }, [workspacesQuery.data, overview.workspaces, allTasks]);

  const filteredTasks = useMemo(() => {
    if (!projectFilter) return allTasks;
    const norm = projectFilter.toLowerCase();
    return allTasks.filter((t) => (t.project_dir || '').toLowerCase() === norm);
  }, [allTasks, projectFilter]);

  const activeWorktreeCount = useMemo(() => {
    const wt = overview.worktrees;
    if (Array.isArray(wt)) return wt.filter((w) => (w as { state?: string }).state !== 'cleaned').length;
    return filteredTasks.filter((t) => Boolean(t.branch_name)).length;
  }, [overview.worktrees, filteredTasks]);

  const tokenSummary = useMemo(() => {
    const lu = overview.live_usage as { totals?: { cache_hit_rate_pct?: number; est_cost_usd_today?: number } } | undefined;
    const totals = lu?.totals;
    if (!totals) return '';
    const hit = typeof totals.cache_hit_rate_pct === 'number'
      ? `${totals.cache_hit_rate_pct.toFixed(1)}% ${tr(lang, 'cache', '缓存')}`
      : '';
    const usd = typeof totals.est_cost_usd_today === 'number' ? `$${totals.est_cost_usd_today.toFixed(2)}` : '';
    return [hit, usd].filter(Boolean).join(' / ');
  }, [overview.live_usage, lang]);

  const handleResetDemo = useCallback(() => {
    resetDemoSandbox();
    useWorkbenchStore.getState().selectEntity(null);
    qc.invalidateQueries();
    toast.success(tr(lang, 'Interactive demo sandbox reset to initial state', '交互式演示沙盒已重置为初始状态'));
  }, [lang, qc]);

  const handleProbeAll = useCallback(async () => {
    try {
      await apiPost('/api/probe', {});
      toast.success(tr(lang, 'All assistants probed', '已完成全部助手在线状态刷新'));
      refreshAll();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  }, [lang, refreshAll]);

  const openTaskOnView = useCallback(
    (taskId: string) => {
      useWorkbenchStore.getState().selectEntity({ kind: 'task', id: taskId });
      if (activeView !== 'today') {
        setSelectedTaskId(taskId);
      }
    },
    [activeView],
  );

  return (
    <AppShell
      activeView={activeView}
      onSelectView={navigateView}
      lang={lang}
      onToggleLang={toggleLang}
      theme={theme}
      onToggleTheme={toggleTheme}
      isDemo={demo}
      blockingCount={inboxQuery.data?.counts?.p0 ?? 0}
      projectFilter={projectFilter}
      onProjectFilterChange={setProjectFilter}
      workspaces={workspaces}
      onOpenCommand={() => setCmdOpen(true)}
      onOpenDispatch={() => setDispatchOpen(true)}
      docked={activeView === 'today'}
      stageMode={stageMode}
      onToggleStageMode={(next) => (next ? setStageMode(next) : toggleStageMode())}
      sseStatus={sseStatus}
      sseCursor={sseCursor}
      activeWorktreeCount={activeWorktreeCount}
      tokenSummary={tokenSummary}
      bottomOpen={bottomOpen}
      onToggleBottomConsole={toggleBottomOpen}
      onResetDemo={demo ? handleResetDemo : undefined}
    >
      {overviewQuery.isError && (
        <div
          role="alert"
          data-testid="overview-error-banner"
          className="px-4 py-2.5 bg-[var(--status-err-bg)] border-b border-[var(--status-err)]/30 text-[var(--status-err)] flex flex-wrap items-center justify-between gap-3 text-xs shrink-0"
        >
          <span className="inline-flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span className="truncate">
              {tr(lang, 'Failed to sync workbench state:', '无法同步工作台状态：')}{' '}
              {String((overviewQuery.error as Error)?.message || tr(lang, 'Local CollabHub service unreachable.', '无法连接本机 CollabHub 服务。'))}
            </span>
          </span>
          <button
            type="button"
            onClick={() => {
              overviewQuery.refetch();
              refreshAll();
            }}
            className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[var(--bg-solid)] border border-[var(--status-err)]/30 text-[var(--text-primary)] font-medium shrink-0"
          >
            <RefreshCw className="w-3 h-3" />
            {tr(lang, 'Retry', '重试')}
          </button>
        </div>
      )}
      {activeView === 'today' && (
        <TodayView
          lang={lang}
          theme={theme}
          overview={overview}
          overviewLoading={overviewQuery.isLoading}
          overviewError={overviewQuery.isError}
          inbox={inboxQuery.data}
          projectDir={projectFilter}
          onRefresh={refreshAll}
          onOpenTask={openTaskOnView}
          onOpenDispatch={() => setDispatchOpen(true)}
          onNavigate={navigateView}
        />
      )}
      {activeView === 'tasks' && (
        <Suspense fallback={<div className="p-6 text-xs text-[var(--text-muted)]">{tr(lang, 'Loading tasks...', '正在加载任务视图...')}</div>}>
          <TasksView
            lang={lang}
            theme={theme}
            tasks={filteredTasks}
            projectDir={projectFilter}
            onOpenTask={setSelectedTaskId}
            onRefresh={refreshAll}
          />
        </Suspense>
      )}
      {activeView === 'code' && (
        <Suspense fallback={<div className="p-6 text-xs text-[var(--text-muted)]">{tr(lang, 'Loading code graph...', '正在加载代码与依赖图...')}</div>}>
          <CodeView
            lang={lang}
            theme={theme}
            overview={overview}
            projectDir={projectFilter}
            onRefresh={refreshAll}
          />
        </Suspense>
      )}
      {activeView === 'govern' && (
        <Suspense fallback={<div className="p-6 text-xs text-[var(--text-muted)]">{tr(lang, 'Loading AI governance...', '正在加载 AI 治理工作台...')}</div>}>
          <GovernanceView lang={lang} theme={theme} />
        </Suspense>
      )}
      {activeView === 'studio' && (
        <Suspense fallback={<div className="p-6 text-xs text-[var(--text-muted)]">{tr(lang, 'Loading studio...', '正在加载用量与设置...')}</div>}>
          <StudioView
            lang={lang}
            theme={theme}
            overview={overview}
            projectDir={projectFilter}
          />
        </Suspense>
      )}

      <CommandPalette
        open={cmdOpen}
        onOpenChange={setCmdOpen}
        lang={lang}
        theme={theme}
        tasks={filteredTasks}
        onNavigate={navigateView}
        onOpenTask={(t) => {
          useWorkbenchStore.getState().selectEntity({ kind: 'task', id: t.task_id });
          if (activeView === 'today') {
            navigateView('today');
          } else {
            setSelectedTaskId(t.task_id);
          }
        }}
        onOpenDispatch={() => setDispatchOpen(true)}
        onProbeAll={handleProbeAll}
        onToggleTheme={toggleTheme}
        onToggleLang={toggleLang}
        stageMode={stageMode}
        onToggleStageMode={() => {
          if (activeView !== 'today') {
            navigateView('today');
            setStageMode('canvas');
          } else {
            toggleStageMode();
          }
        }}
        onToggleConsole={toggleBottomOpen}
      />

      <DispatchModal
        open={dispatchOpen}
        onClose={() => setDispatchOpen(false)}
        lang={lang}
        members={members}
        workspaces={workspaces}
        onDispatched={refreshAll}
      />

      <TaskDrawer
        taskId={activeView === 'today' ? null : selectedTaskId}
        tasks={allTasks}
        lang={lang}
        onClose={() => setSelectedTaskId(null)}
        onRefresh={refreshAll}
      />
    </AppShell>
  );
}
export default App;
