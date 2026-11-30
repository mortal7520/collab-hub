import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AppShell } from './components/AppShell';
import { CommandPalette } from './components/CommandPalette';
import { DispatchModal } from './components/DispatchModal';
import { TaskDrawer } from './components/TaskDrawer';
import { apiGet, apiPost, isStaticDemoMode } from './lib/api';
import { Lang, tr, ViewId } from './lib/i18n';
import type { MemberStatus, ReviewInbox, TaskRow } from './lib/types';
import { AnalyticsView } from './views/AnalyticsView';
import { DagView } from './views/DagView';
import { GraphView } from './views/GraphView';
import { McpHubView } from './views/McpHubView';
import { OverviewView } from './views/OverviewView';
import { RoomsView } from './views/RoomsView';
import { SkillsView } from './views/SkillsView';
import { SystemView } from './views/SystemView';
import { TasksView } from './views/TasksView';
import { WorktreesView } from './views/WorktreesView';

const SHORTCUT_VIEWS: Record<string, ViewId> = {
  '1': 'overview',
  '2': 'tasks',
  '3': 'dag',
  '4': 'rooms',
  '5': 'graph',
  '6': 'analytics',
  '7': 'mcphub',
  '8': 'skills',
  '9': 'worktrees',
  '0': 'system',
};

function readInitialView(): ViewId {
  if (typeof window === 'undefined') return 'overview';
  const hash = window.location.hash.replace(/^#\/?/, '').trim() as ViewId;
  return Object.values(SHORTCUT_VIEWS).includes(hash) ? hash : 'overview';
}

export function App() {
  const qc = useQueryClient();
  const demo = isStaticDemoMode();

  const [activeView, setActiveView] = useState<ViewId>(readInitialView);
  const [lang, setLang] = useState<Lang>(() => {
    try {
      const saved = localStorage.getItem('collabhub-lang');
      if (saved === 'en' || saved === 'zh') return saved;
    } catch {
      /* storage unavailable */
    }
    return 'zh';
  });
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem('collabhub-theme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      /* storage unavailable */
    }
    return 'dark';
  });
  const [projectFilter, setProjectFilter] = useState('');
  const [cmdOpen, setCmdOpen] = useState(false);
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const lastSseRefresh = useRef(0);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('collabhub-theme', theme);
    } catch {
      /* storage unavailable */
    }
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem('collabhub-lang', lang);
    } catch {
      /* storage unavailable */
    }
  }, [lang]);

  const navigateView = useCallback((vid: ViewId) => {
    setActiveView(vid);
    try {
      window.history.replaceState(null, '', `#${vid}`);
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
    setLang((prev) => (prev === 'zh' ? 'en' : 'zh'));
  }, []);

  const overviewQuery = useQuery({
    queryKey: ['overview'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/overview'),
    refetchInterval: demo ? false : 15000,
  });

  const inboxQuery = useQuery({
    queryKey: ['v4-review-inbox', projectFilter],
    queryFn: () =>
      apiGet<ReviewInbox>(
        projectFilter ? `/api/v4/review-inbox?project_dir=${encodeURIComponent(projectFilter)}` : '/api/v4/review-inbox',
      ),
    refetchInterval: demo ? false : 12000,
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
    qc.invalidateQueries({ queryKey: ['task-logs'] });
    qc.invalidateQueries({ queryKey: ['task-steering'] });
  }, [qc]);

  useEffect(() => {
    if (demo) return;
    const es = new EventSource('/api/events/stream');
    const onMessage = () => {
      const now = Date.now();
      if (now - lastSseRefresh.current < 800) return;
      lastSseRefresh.current = now;
      refreshAll();
    };
    es.onmessage = onMessage;
    return () => {
      es.close();
    };
  }, [demo, refreshAll]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
      if (e.metaKey || e.ctrlKey) return;
      if (e.altKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        const cycle: ViewId[] = ['overview', 'tasks', 'dag'];
        const next = cycle[(cycle.indexOf(activeView) + 1) % cycle.length];
        navigateView(next);
        return;
      }
      if (!e.altKey && SHORTCUT_VIEWS[e.key]) {
        e.preventDefault();
        navigateView(SHORTCUT_VIEWS[e.key]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeView, navigateView]);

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
    if (Array.isArray(apiProjects) && apiProjects.length > 0) {
      return apiProjects;
    }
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

  const handleProbeAll = useCallback(async () => {
    try {
      await apiPost('/api/probe', {});
      toast.success(tr(lang, 'Live fleet probe finished', '已完成全部 Agent 连通性探活'));
      refreshAll();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  }, [lang, refreshAll]);

  return (
    <AppShell
      activeView={activeView}
      onSelectView={navigateView}
      lang={lang}
      onToggleLang={toggleLang}
      theme={theme}
      onToggleTheme={toggleTheme}
      isDemo={demo}
      p0Count={inboxQuery.data?.counts?.p0 ?? 0}
      projectFilter={projectFilter}
      onProjectFilterChange={setProjectFilter}
      workspaces={workspaces}
      onOpenCommand={() => setCmdOpen(true)}
      onOpenDispatch={() => setDispatchOpen(true)}
    >
      {activeView === 'overview' && (
        <OverviewView
          lang={lang}
          theme={theme}
          overview={overview}
          inbox={inboxQuery.data}
          onRefresh={refreshAll}
          onOpenTask={setSelectedTaskId}
          onOpenDispatch={() => setDispatchOpen(true)}
        />
      )}
      {activeView === 'tasks' && (
        <TasksView
          lang={lang}
          tasks={filteredTasks}
          onOpenTask={setSelectedTaskId}
          onRefresh={refreshAll}
        />
      )}
      {activeView === 'dag' && (
        <DagView
          lang={lang}
          theme={theme}
          tasks={filteredTasks}
          projectDir={projectFilter}
          onOpenTask={setSelectedTaskId}
          onRefresh={refreshAll}
        />
      )}
      {activeView === 'rooms' && <RoomsView lang={lang} theme={theme} />}
      {activeView === 'graph' && <GraphView lang={lang} theme={theme} projectDir={projectFilter} />}
      {activeView === 'analytics' && (
        <AnalyticsView lang={lang} theme={theme} overview={overview} projectDir={projectFilter} />
      )}
      {activeView === 'mcphub' && <McpHubView lang={lang} theme={theme} />}
      {activeView === 'skills' && <SkillsView lang={lang} projectDir={projectFilter} />}
      {activeView === 'worktrees' && (
        <WorktreesView lang={lang} overview={overview} onRefresh={refreshAll} />
      )}
      {activeView === 'system' && <SystemView lang={lang} projectDir={projectFilter} />}

      <CommandPalette
        open={cmdOpen}
        onOpenChange={setCmdOpen}
        lang={lang}
        theme={theme}
        tasks={filteredTasks}
        onNavigate={navigateView}
        onOpenTask={(t) => setSelectedTaskId(t.task_id)}
        onOpenDispatch={() => setDispatchOpen(true)}
        onProbeAll={handleProbeAll}
        onToggleTheme={toggleTheme}
        onToggleLang={toggleLang}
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
        taskId={selectedTaskId}
        tasks={allTasks}
        lang={lang}
        onClose={() => setSelectedTaskId(null)}
        onRefresh={refreshAll}
      />
    </AppShell>
  );
}
export default App;
