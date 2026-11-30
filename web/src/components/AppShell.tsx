import {
  Activity,
  BarChart3,
  CheckCircle2,
  FolderGit2,
  GitBranch,
  Inbox,
  Layers,
  LayoutPanelLeft,
  MessagesSquare,
  Moon,
  Network,
  Play,
  Plug,
  Search,
  Settings2,
  Sun,
  Workflow,
} from 'lucide-react';
import { Lang, NAV_GROUPS, tr, VIEW_META, ViewId } from '../lib/i18n';

const VIEW_ICON: Record<ViewId, React.ComponentType<{ className?: string }>> = {
  overview: Inbox,
  tasks: CheckCircle2,
  dag: Workflow,
  rooms: MessagesSquare,
  graph: Network,
  analytics: BarChart3,
  mcphub: Plug,
  skills: Layers,
  worktrees: GitBranch,
  system: Settings2,
};

interface AppShellProps {
  activeView: ViewId;
  onSelectView: (v: ViewId) => void;
  lang: Lang;
  onToggleLang: () => void;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  isDemo: boolean;
  p0Count: number;
  projectFilter: string;
  onProjectFilterChange: (p: string) => void;
  workspaces: Array<{ name: string; path: string }>;
  onOpenCommand: () => void;
  onOpenDispatch: () => void;
  children: React.ReactNode;
}

export function AppShell({
  activeView,
  onSelectView,
  lang,
  onToggleLang,
  theme,
  onToggleTheme,
  isDemo,
  p0Count,
  projectFilter,
  onProjectFilterChange,
  workspaces,
  onOpenCommand,
  onOpenDispatch,
  children,
}: AppShellProps) {
  const meta = VIEW_META[activeView];

  return (
    <div className="h-screen w-full flex overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Left Navigation Rail */}
      <aside className="w-60 shrink-0 hidden md:flex flex-col bg-[var(--bg-surface)] hairline-r">
        <div className="h-12 px-4 hairline-b flex items-center justify-between">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-2.5 h-2.5 rounded-sm bg-[var(--status-ok)] shrink-0" />
            <span className="text-sm font-semibold tracking-tight truncate">CollabHub</span>
            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-hairline)] text-[var(--text-secondary)]">
              v4.0
            </span>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-5" aria-label="Primary Navigation">
          {NAV_GROUPS.map((grp) => (
            <div key={grp.id}>
              <div className="px-2.5 mb-1.5 text-[11px] font-medium text-[var(--text-muted)] tracking-wide">
                {lang === 'zh' ? grp.labelZh : grp.labelEn}
              </div>
              <div className="space-y-0.5">
                {grp.items.map((vid) => {
                  const Icon = VIEW_ICON[vid];
                  const active = activeView === vid;
                  return (
                    <button
                      key={vid}
                      type="button"
                      data-nav-view={vid}
                      onClick={() => onSelectView(vid)}
                      className={`btn-press w-full flex items-center justify-between px-2.5 py-1.5 rounded-md text-xs transition-colors ${
                        active
                          ? 'bg-[var(--bg-active)] text-[var(--text-primary)] font-medium'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 truncate">
                        <Icon className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{lang === 'zh' ? VIEW_META[vid].zh : VIEW_META[vid].en}</span>
                      </span>
                      <span className="flex items-center gap-1.5 shrink-0">
                        {vid === 'overview' && p0Count > 0 && (
                          <span className="font-mono text-[10px] px-1.5 rounded-full bg-red-500/20 text-[var(--status-err)]">
                            {p0Count}
                          </span>
                        )}
                        <kbd className="font-mono text-[10px] text-[var(--text-muted)]">{VIEW_META[vid].shortcut}</kbd>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="p-3 hairline-t space-y-2 text-[11px]">
          <div className="flex items-center justify-between text-[var(--text-secondary)]">
            <span className="flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 text-[var(--status-ok)]" />
              {isDemo ? tr(lang, 'Demo Preview', '离线演示') : tr(lang, 'Live Local Hub', '本地实机运行中')}
            </span>
            <a
              href={isDemo ? './cockpit.html' : '/cockpit'}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)] flex items-center gap-1"
            >
              <LayoutPanelLeft className="w-3 h-3" />
              Cockpit
            </a>
          </div>
          {!isDemo && (
            <div className="text-[10px] text-[var(--text-muted)] flex items-center justify-between">
              <span>Port 5290</span>
              <a href="/?legacy=1" className="hover:text-[var(--text-primary)] underline">v3 legacy</a>
            </div>
          )}
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top 48px Minimal Command Strip */}
        <header className="h-12 shrink-0 px-4 sm:px-6 hairline-b bg-[var(--bg-canvas)] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="md:hidden">
              <select
                aria-label="Navigate view"
                value={activeView}
                onChange={(e) => onSelectView(e.target.value as ViewId)}
                className="px-2 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-xs"
              >
                {(Object.keys(VIEW_META) as ViewId[]).map((vid) => (
                  <option key={vid} value={vid}>{lang === 'zh' ? VIEW_META[vid].zh : VIEW_META[vid].en}</option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-semibold tracking-tight truncate">
                {lang === 'zh' ? meta.zh : meta.en}
              </h1>
              <p className="text-[11px] text-[var(--text-muted)] truncate hidden sm:block">
                {lang === 'zh' ? meta.subZh : meta.subEn}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {workspaces.length > 0 && (
              <label className="hidden lg:flex items-center gap-1.5 px-2 py-1 rounded-md bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-xs">
                <FolderGit2 className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                <select
                  aria-label="Filter workspace project"
                  value={projectFilter}
                  onChange={(e) => onProjectFilterChange(e.target.value)}
                  className="bg-transparent outline-none text-xs max-w-[140px]"
                >
                  <option value="">{tr(lang, 'All Projects', '全部项目')}</option>
                  {workspaces.map((w) => (
                    <option key={w.path} value={w.path}>{w.name}</option>
                  ))}
                </select>
              </label>
            )}

            <button
              type="button"
              id="btnCommandPalette"
              onClick={onOpenCommand}
              className="btn-press flex items-center gap-2 px-2.5 py-1 rounded-md bg-[var(--bg-surface)] border border-[var(--border-hairline)] hover:border-[var(--border-strong)] text-xs text-[var(--text-secondary)]"
            >
              <Search className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{tr(lang, 'Search', '命令搜索')}</span>
              <kbd className="font-mono text-[10px] px-1 rounded bg-[var(--bg-elevated)] text-[var(--text-muted)]">Ctrl K</kbd>
            </button>

            <button
              type="button"
              id="btnThemeToggle"
              onClick={onToggleTheme}
              title={tr(lang, 'Toggle theme', '切换深浅主题')}
              aria-label={tr(lang, 'Toggle theme', '切换深浅主题')}
              className="btn-press p-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
            >
              {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            </button>

            <button
              type="button"
              id="btnLangToggle"
              onClick={onToggleLang}
              className="btn-press px-2 py-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[11px] font-mono text-[var(--text-secondary)]"
            >
              {lang === 'zh' ? 'EN' : '中文'}
            </button>

            <button
              type="button"
              id="btnTopDispatch"
              onClick={onOpenDispatch}
              className="btn-press flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] hover:opacity-90"
            >
              <Play className="w-3 h-3" />
              <span>{tr(lang, 'Dispatch', '派发')}</span>
            </button>
          </div>
        </header>

        {/* Main Scroll Container */}
        <main className="flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="max-w-[1440px] mx-auto space-y-5">
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
