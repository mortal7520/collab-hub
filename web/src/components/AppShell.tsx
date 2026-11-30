import {
  Activity,
  FolderOpen,
  GitBranch,
  Home,
  LayoutList,
  Moon,
  Plus,
  Search,
  SlidersHorizontal,
  Sun,
} from 'lucide-react';
import { Lang, tr, VIEW_META, VIEW_ORDER, ViewId } from '../lib/i18n';

const VIEW_ICON: Record<ViewId, React.ComponentType<{ className?: string }>> = {
  today: Home,
  tasks: LayoutList,
  code: GitBranch,
  studio: SlidersHorizontal,
};

interface AppShellProps {
  activeView: ViewId;
  onSelectView: (v: ViewId) => void;
  lang: Lang;
  onToggleLang: () => void;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  isDemo: boolean;
  blockingCount: number;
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
  blockingCount,
  projectFilter,
  onProjectFilterChange,
  workspaces,
  onOpenCommand,
  onOpenDispatch,
  children,
}: AppShellProps) {
  return (
    <div className="min-h-screen w-full flex flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Sticky Minimal Top Navigation Bar */}
      <header className="sticky top-0 z-30 bg-[var(--bg-canvas)]/92 backdrop-blur-md hairline-b">
        <div className="max-w-[1160px] mx-auto px-5 sm:px-8 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-6 min-w-0">
            <button
              type="button"
              onClick={() => onSelectView('today')}
              className="flex items-center gap-2.5 shrink-0 text-left"
            >
              <span className="w-7 h-7 rounded-lg accent-btn flex items-center justify-center shadow-sm">
                <svg viewBox="0 0 16 16" className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
                  <circle cx="8" cy="8" r="2.1" fill="currentColor" stroke="none" />
                  <circle cx="3.2" cy="3.5" r="1.4" />
                  <circle cx="12.8" cy="3.5" r="1.4" />
                  <circle cx="8" cy="13.2" r="1.4" />
                  <path d="M6.4 6.5 4.3 4.6M9.6 6.5l2.1-1.9M8 10.1v1.7" />
                </svg>
              </span>
              <span className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">CollabHub</span>
            </button>

            <nav className="hidden md:flex items-center gap-1" aria-label="Primary Navigation">
              {VIEW_ORDER.map((vid) => {
                const Icon = VIEW_ICON[vid];
                const active = activeView === vid;
                return (
                  <button
                    key={vid}
                    type="button"
                    data-nav-view={vid}
                    onClick={() => onSelectView(vid)}
                    className={`btn-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[13px] transition-colors ${
                      active
                        ? 'bg-[var(--bg-active)] text-[var(--text-primary)] font-medium'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5 shrink-0" />
                    <span>{lang === 'zh' ? VIEW_META[vid].zh : VIEW_META[vid].en}</span>
                    {vid === 'today' && blockingCount > 0 && (
                      <span className="ml-0.5 min-w-[18px] h-[18px] px-1 inline-flex items-center justify-center rounded-full text-[11px] font-mono bg-[var(--status-err-bg)] text-[var(--status-err)]">
                        {blockingCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {workspaces.length > 0 && (
              <label className="hidden lg:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg ghost-btn text-xs">
                <FolderOpen className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                <select
                  aria-label={tr(lang, 'Workspace scope', '项目范围')}
                  value={projectFilter}
                  onChange={(e) => onProjectFilterChange(e.target.value)}
                  className="bg-transparent outline-none text-xs max-w-[140px] cursor-pointer text-[var(--text-primary)]"
                >
                  <option value="">{tr(lang, 'All projects', '全部项目')}</option>
                  {workspaces.map((w) => (
                    <option key={w.path} value={w.path}>{w.name}</option>
                  ))}
                </select>
              </label>
            )}

            <button
              type="button"
              onClick={onOpenCommand}
              title={tr(lang, 'Quick Search (Ctrl+K)', '快速跳转或搜索 (Ctrl+K)')}
              aria-label="Quick Search"
              className="btn-press inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg ghost-btn text-xs"
            >
              <Search className="w-3.5 h-3.5" />
              <span className="hidden xl:inline text-[var(--text-muted)] font-mono text-[11px]">Ctrl K</span>
            </button>

            <button
              type="button"
              id="btnThemeToggle"
              onClick={onToggleTheme}
              title={tr(lang, 'Switch color theme', '切换暖白 / 深色界面')}
              aria-label="Toggle color theme"
              className="btn-press p-2 rounded-lg ghost-btn"
            >
              {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            </button>

            <button
              type="button"
              id="btnLangToggle"
              onClick={onToggleLang}
              className="btn-press px-2.5 py-1.5 rounded-lg ghost-btn text-xs font-medium"
            >
              {lang === 'zh' ? 'EN' : '中文'}
            </button>

            <button
              type="button"
              onClick={onOpenDispatch}
              className="btn-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[13px] font-medium accent-btn shadow-sm"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{tr(lang, 'New Task', '派发任务')}</span>
            </button>
          </div>
        </div>

        {/* Clean mobile 4-tab bar */}
        <div className="md:hidden px-4 pb-2.5 flex items-center gap-1.5 overflow-x-auto">
          {VIEW_ORDER.map((vid) => {
            const active = activeView === vid;
            return (
              <button
                key={vid}
                type="button"
                data-mobile-nav={vid}
                onClick={() => onSelectView(vid)}
                className={`btn-press shrink-0 px-3 py-1 rounded-lg text-xs ${
                  active
                    ? 'bg-[var(--bg-active)] text-[var(--text-primary)] font-medium'
                    : 'text-[var(--text-secondary)]'
                }`}
              >
                {lang === 'zh' ? VIEW_META[vid].zh : VIEW_META[vid].en}
              </button>
            );
          })}
        </div>
      </header>

      {/* Spacious Centered Main Content */}
      <main className="flex-1 w-full max-w-[1160px] mx-auto px-5 sm:px-8 py-8 sm:py-10">
        {children}
      </main>

      {/* Quiet Footer */}
      <footer className="max-w-[1160px] w-full mx-auto px-5 sm:px-8 py-5 hairline-t flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--text-muted)]">
        <span className="inline-flex items-center gap-2">
          <Activity className="w-3.5 h-3.5 text-[var(--status-ok)]" />
          {isDemo ? tr(lang, 'Interactive Demo Preview', '静态示例预览模式') : tr(lang, 'Local Service Connected (Port 5290)', '本机服务运行中 (端口 5290)')}
        </span>
        <div className="flex items-center gap-4">
          <a href={isDemo ? './cockpit.html' : '/cockpit'} className="hover:text-[var(--text-primary)] transition-colors">
            {tr(lang, 'Compact Cockpit', '迷你驾驶舱')}
          </a>
          <a href={isDemo ? './legacy.html' : '/?legacy=1'} className="hover:text-[var(--text-primary)] transition-colors">
            {tr(lang, 'Classic Layout', '经典旧版界面')}
          </a>
        </div>
      </footer>
    </div>
  );
}
