import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import { AppShell } from './components/AppShell';
import { CommandPalette } from './components/CommandPalette';
import { DispatchModal } from './components/DispatchModal';
import { TaskDrawer } from './components/TaskDrawer';
import { apiPost, isStaticDemoMode, resetDemoSandbox } from './lib/api';
import { useApiAction, usePollingResource } from './lib/hooks';
import { type Lang, tr, VIEW_ORDER, type ViewId } from './lib/i18n';
import { startWorkbenchSse } from './lib/sseClient';
import type { MemberStatus, ReviewInbox, TaskRow } from './lib/types';
import { useWorkbenchStore } from './stores/useWorkbenchStore';
import { TodayView } from './views/TodayView';

const TasksView = lazy(() => import('./views/TasksView').then((m) => ({ default: m.TasksView })));
const CodeView = lazy(() => import('./views/CodeView').then((m) => ({ default: m.CodeView })));
const GovernanceView = lazy(() => import('./views/GovernanceView'));
const StudioView = lazy(() => import('./views/StudioView').then((m) => ({ default: m.StudioView })));

const SHORTCUT_VIEWS: Record<string, ViewId> = { '1': 'today', '2': 'tasks', '3': 'code', '4': 'govern', '5': 'studio' };
const LEGACY_HASH: Record<string, ViewId> = { overview: 'today', workbench: 'today', dag: 'tasks', rooms: 'tasks', graph: 'code', worktrees: 'code', governance: 'govern', fleet: 'govern', arena: 'govern', analytics: 'studio', mcphub: 'studio', skills: 'studio', system: 'studio' };
const REFRESH_KEYS = ['overview', 'v4-review-inbox', 'v4-collisions', 'v5-topology', 'v5-worktree-diff', 'v5-worktree-file-diff', 'worktree-comments', 'task-steering'];

function readInitialView(): ViewId {
  if (typeof window === 'undefined') return 'today';
  const hash = window.location.hash.replace(/^#\/?/, '').trim();
  return VIEW_ORDER.includes(hash as ViewId) ? (hash as ViewId) : (LEGACY_HASH[hash] || 'today');
}

function readPref<T extends string>(param: string, key: string, allowed: readonly T[], fallback: () => T): T {
  try {
    if (typeof window !== 'undefined') {
      const qp = new URLSearchParams(window.location.search).get(param)?.toLowerCase() as T | undefined;
      if (qp && allowed.includes(qp)) return qp;
    }
    const saved = localStorage.getItem(key) as T | null;
    if (saved && allowed.includes(saved)) return saved;
  } catch { /* ignore */ }
  return fallback();
}

export function App() {
  const qc = useQueryClient();
  const demo = isStaticDemoMode();
  const { run } = useApiAction();
  const [activeView, setActiveView] = useState<ViewId>(readInitialView);
  const [lang, setLang] = useState<Lang>(() => readPref('lang', 'collabhub-lang', ['en', 'zh'] as const, () => (typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('zh') ? 'zh' : 'en')));
  const [theme, setTheme] = useState<'dark' | 'light'>(() => readPref('theme', 'collabhub-v41-theme', ['dark', 'light'] as const, () => 'light'));
  const [projectFilter, setProjectFilter] = useState('');
  const [cmdOpen, setCmdOpen] = useState(false);
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  const wb = useWorkbenchStore(useShallow((s) => ({ stageMode: s.stageMode, setStageMode: s.setStageMode, toggleStageMode: s.toggleStageMode, sseStatus: s.sseStatus, sseCursor: s.sseCursor, bottomOpen: s.bottomOpen, toggleBottomOpen: s.toggleBottomOpen, railCollapsed: s.railCollapsed, setRailCollapsed: s.setRailCollapsed })));

  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('collabhub-v41-theme', theme); } catch { /* ignore */ }
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    document.title = lang === 'zh' ? 'CollabHub | 多 Agent 实时协同工作台' : 'CollabHub | Multi-Agent Engineering Workbench';
  }, [lang]);

  useEffect(() => {
    const sync = () => setActiveView(readInitialView());
    window.addEventListener('hashchange', sync);
    window.addEventListener('popstate', sync);
    return () => {
      window.removeEventListener('hashchange', sync);
      window.removeEventListener('popstate', sync);
    };
  }, []);

  const navigateView = useCallback((vid: ViewId) => {
    setActiveView(vid);
    try { if (window.location.hash !== `#${vid}`) window.history.pushState(null, '', `#${vid}`); } catch { /* ignore */ }
  }, []);

  const toggleTheme = useCallback(() => {
    const update = () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
    if (document.startViewTransition && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) document.startViewTransition(() => flushSync(update));
    else update();
  }, []);

  const toggleLang = useCallback(() => {
    setLang((prev) => {
      const next: Lang = prev === 'zh' ? 'en' : 'zh';
      try { localStorage.setItem('collabhub-lang', next); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const overviewQ = usePollingResource<Record<string, unknown>>(['overview'], '/api/overview', { refetchInterval: demo ? false : 30000 });
  const inboxQ = usePollingResource<ReviewInbox>(['v4-review-inbox', projectFilter], projectFilter ? `/api/v4/review-inbox?project_dir=${encodeURIComponent(projectFilter)}` : '/api/v4/review-inbox', { refetchInterval: demo ? false : 30000 });
  const workspacesQ = usePollingResource<{ projects?: Array<{ name: string; path: string }> }>(['workspaces'], '/api/workspaces', { staleTime: 60000 });

  const refreshAll = useCallback(() => REFRESH_KEYS.forEach((k) => qc.invalidateQueries({ queryKey: [k] })), [qc]);
  useEffect(() => startWorkbenchSse(qc), [qc]);

  const flipCanvasStage = useCallback(() => {
    if (activeView !== 'today') {
      navigateView('today');
      wb.setStageMode('canvas');
    } else {
      wb.toggleStageMode();
    }
  }, [activeView, navigateView, wb]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable = ['input', 'textarea', 'select'].includes(target?.tagName?.toLowerCase() || '') || target?.isContentEditable;
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const lower = e.key.toLowerCase();
        const action =
          lower === 'g' ? flipCanvasStage
            : lower === 'b' && !isEditable ? () => wb.setRailCollapsed(!wb.railCollapsed)
              : lower === 'j' && !isEditable ? wb.toggleBottomOpen
                : null;
        if (action) {
          e.preventDefault();
          action();
          return;
        }
      }
      if (!isEditable && !e.metaKey && !e.ctrlKey && !e.altKey && SHORTCUT_VIEWS[e.key]) {
        e.preventDefault();
        navigateView(SHORTCUT_VIEWS[e.key]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [flipCanvasStage, navigateView, wb]);

  const overview = overviewQ.data || {};
  const members = useMemo(() => (Array.isArray(overview.members) ? overview.members : []) as MemberStatus[], [overview.members]);
  const allTasks = useMemo(() => (Array.isArray(overview.tasks) ? overview.tasks : []) as TaskRow[], [overview.tasks]);
  const workspaces = useMemo(() => {
    if (Array.isArray(workspacesQ.data?.projects) && workspacesQ.data.projects.length > 0) return workspacesQ.data.projects;
    if (Array.isArray(overview.workspaces) && overview.workspaces.length > 0) return overview.workspaces as Array<{ name: string; path: string }>;
    const seen = new Map<string, string>();
    for (const t of allTasks) if (t.project_dir) seen.set(t.project_dir, t.project_dir.split(/[\\/]/).filter(Boolean).pop() || t.project_dir);
    return [...seen.entries()].map(([path, name]) => ({ name, path }));
  }, [workspacesQ.data, overview.workspaces, allTasks]);

  const filteredTasks = useMemo(() => (!projectFilter ? allTasks : allTasks.filter((t) => (t.project_dir || '').toLowerCase() === projectFilter.toLowerCase())), [allTasks, projectFilter]);
  const activeWorktreeCount = useMemo(
    () => (Array.isArray(overview.worktrees) ? overview.worktrees.filter((w) => (w as { state?: string }).state !== 'cleaned').length : filteredTasks.filter((t) => Boolean(t.branch_name)).length),
    [overview.worktrees, filteredTasks],
  );
  const tokenSummary = useMemo(() => {
    const t = (overview.live_usage as { totals?: { cache_hit_rate_pct?: number; est_cost_usd_today?: number } } | undefined)?.totals;
    if (!t) return '';
    return [typeof t.cache_hit_rate_pct === 'number' ? `${t.cache_hit_rate_pct.toFixed(1)}% ${tr(lang, 'cache', '缓存')}` : '', typeof t.est_cost_usd_today === 'number' ? `$${t.est_cost_usd_today.toFixed(2)}` : ''].filter(Boolean).join(' / ');
  }, [overview.live_usage, lang]);

  const handleResetDemo = useCallback(() => {
    resetDemoSandbox();
    useWorkbenchStore.getState().selectEntity(null);
    qc.invalidateQueries();
    toast.success(tr(lang, 'Interactive demo sandbox reset to initial state', '交互式演示沙盒已重置为初始状态'));
  }, [lang, qc]);

  const openTaskOnView = useCallback((taskId: string) => {
    useWorkbenchStore.getState().selectEntity({ kind: 'task', id: taskId });
    if (activeView !== 'today') setSelectedTaskId(taskId);
  }, [activeView]);

  const renderLazy = (en: string, zh: string, node: React.ReactNode) => (
    <Suspense fallback={<div className="p-6 text-xs text-[var(--text-muted)]">{tr(lang, en, zh)}</div>}>{node}</Suspense>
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
      blockingCount={inboxQ.data?.counts?.p0 ?? 0}
      projectFilter={projectFilter}
      onProjectFilterChange={setProjectFilter}
      workspaces={workspaces}
      onOpenCommand={() => setCmdOpen(true)}
      onOpenDispatch={() => setDispatchOpen(true)}
      docked={activeView === 'today'}
      stageMode={wb.stageMode}
      onToggleStageMode={(next) => (next ? wb.setStageMode(next) : wb.toggleStageMode())}
      sseStatus={wb.sseStatus}
      sseCursor={wb.sseCursor}
      activeWorktreeCount={activeWorktreeCount}
      tokenSummary={tokenSummary}
      bottomOpen={wb.bottomOpen}
      onToggleBottomConsole={wb.toggleBottomOpen}
      onResetDemo={demo ? handleResetDemo : undefined}
    >
      {overviewQ.isError && (
        <div role="alert" data-testid="overview-error-banner" className="px-4 py-2.5 bg-[var(--status-err-bg)] border-b border-[var(--status-err)]/30 text-[var(--status-err)] flex flex-wrap items-center justify-between gap-3 text-xs shrink-0">
          <span className="inline-flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span className="truncate">{tr(lang, 'Failed to sync workbench state:', '无法同步工作台状态：')} {String((overviewQ.error as Error)?.message || tr(lang, 'Local CollabHub service unreachable.', '无法连接本机 CollabHub 服务。'))}</span>
          </span>
          <button
            type="button"
            onClick={() => {
              overviewQ.refetch();
              refreshAll();
            }}
            className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[var(--bg-solid)] border border-[var(--status-err)]/30 text-[var(--text-primary)] font-medium shrink-0"
          >
            <RefreshCw className="w-3 h-3" />{tr(lang, 'Retry', '重试')}
          </button>
        </div>
      )}

      {activeView === 'today' && <TodayView lang={lang} theme={theme} overview={overview} overviewLoading={overviewQ.isLoading} overviewError={overviewQ.isError} inbox={inboxQ.data} projectDir={projectFilter} onRefresh={refreshAll} onOpenTask={openTaskOnView} onOpenDispatch={() => setDispatchOpen(true)} onNavigate={navigateView} />}
      {activeView === 'tasks' && renderLazy('Loading tasks...', '正在加载任务视图...', <TasksView lang={lang} theme={theme} tasks={filteredTasks} projectDir={projectFilter} onOpenTask={setSelectedTaskId} onRefresh={refreshAll} />)}
      {activeView === 'code' && renderLazy('Loading code graph...', '正在加载代码与依赖图...', <CodeView lang={lang} theme={theme} overview={overview} projectDir={projectFilter} onRefresh={refreshAll} />)}
      {activeView === 'govern' && renderLazy('Loading AI governance...', '正在加载 AI 治理工作台...', <GovernanceView lang={lang} theme={theme} />)}
      {activeView === 'studio' && renderLazy('Loading studio...', '正在加载用量与设置...', <StudioView lang={lang} theme={theme} overview={overview} projectDir={projectFilter} />)}

      <CommandPalette
        open={cmdOpen}
        onOpenChange={setCmdOpen}
        lang={lang}
        theme={theme}
        tasks={filteredTasks}
        onNavigate={navigateView}
        onOpenTask={(t) => openTaskOnView(t.task_id)}
        onOpenDispatch={() => setDispatchOpen(true)}
        onProbeAll={() => void run(() => apiPost('/api/probe', {}), { key: 'probe', success: tr(lang, 'All assistants probed', '已完成全部助手在线状态刷新'), onSuccess: refreshAll })}
        onToggleTheme={toggleTheme}
        onToggleLang={toggleLang}
        stageMode={wb.stageMode}
        onToggleStageMode={flipCanvasStage}
        onToggleConsole={wb.toggleBottomOpen}
      />
      <DispatchModal open={dispatchOpen} onClose={() => setDispatchOpen(false)} lang={lang} members={members} workspaces={workspaces} onDispatched={refreshAll} />
      <TaskDrawer taskId={activeView === 'today' ? null : selectedTaskId} tasks={allTasks} lang={lang} onClose={() => setSelectedTaskId(null)} onRefresh={refreshAll} />
    </AppShell>
  );
}
export default App;
