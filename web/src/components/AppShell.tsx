import {
  Activity,
  FolderOpen,
  GitBranch,
  LayoutList,
  Moon,
  Network,
  PanelBottom,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
} from 'lucide-react';
import { Lang, tr, VIEW_META, VIEW_ORDER, ViewId } from '../lib/i18n';

const VIEW_ICON: Record<ViewId, React.ComponentType<{ className?: string }>> = {
  today: Sparkles,
  tasks: LayoutList,
  code: GitBranch,
  govern: ShieldCheck,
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
  docked?: boolean;
  stageMode?: 'workbench' | 'canvas';
  onToggleStageMode?: (next?: 'workbench' | 'canvas') => void;
  sseStatus?: string;
  sseCursor?: string;
  activeWorktreeCount?: number;
  tokenSummary?: string;
  bottomOpen?: boolean;
  onToggleBottomConsole?: () => void;
  onResetDemo?: () => void;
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
  docked = false,
  stageMode = 'workbench',
  onToggleStageMode,
  sseStatus = 'connecting',
  sseCursor = 'e0-l0',
  activeWorktreeCount = 0,
  tokenSummary = '',
  bottomOpen = true,
  onToggleBottomConsole,
  onResetDemo,
  children,
}: AppShellProps) {
  const sseTone =
    sseStatus === 'live'
      ? 'bg-[var(--status-ok)]'
      : sseStatus === 'demo'
        ? 'bg-[var(--sky-accent)]'
        : sseStatus === 'reconnecting'
          ? 'bg-[var(--status-warn)]'
          : 'bg-[var(--text-muted)]';

  const sseLabel =
    sseStatus === 'live'
      ? tr(lang, 'SSE Live', '实时连接')
      : sseStatus === 'demo'
        ? tr(lang, 'Interactive Demo Sandbox', '交互式演示沙盒')
        : sseStatus === 'reconnecting'
          ? tr(lang, 'Reconnecting', '重连中')
          : tr(lang, 'Connecting', '连接中');

  return (
    <div
      className={
        docked
          ? 'min-h-screen md:h-dvh md:overflow-hidden w-full flex flex-col text-[var(--text-primary)]'
          : 'min-h-screen w-full flex flex-col text-[var(--text-primary)]'
      }
    >
      <header className="sticky top-0 z-30 shrink-0 glass-surface border-x-0 border-t-0">
        <div
          className={
            docked
              ? 'w-full px-3 h-11 flex items-center justify-between gap-2'
              : 'max-w-[1440px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4'
          }
        >
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => onSelectView('today')}
              className="flex items-center gap-2 shrink-0 text-left"
            >
              <span className="w-6 h-6 rounded-md sky-btn flex items-center justify-center shadow-sm">
                <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
                  <circle cx="8" cy="8" r="2.1" fill="currentColor" stroke="none" />
                  <circle cx="3.2" cy="3.5" r="1.4" />
                  <circle cx="12.8" cy="3.5" r="1.4" />
                  <circle cx="8" cy="13.2" r="1.4" />
                  <path d="M6.4 6.5 4.3 4.6M9.6 6.5l2.1-1.9M8 10.1v1.7" />
                </svg>
              </span>
              <span className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">CollabHub</span>
            </button>

            <nav
              className="hidden md:flex items-center gap-0.5 p-0.5 rounded-lg subtle-band border border-[var(--border-hairline)]"
              aria-label="Primary Navigation"
            >
              {VIEW_ORDER.map((vid) => {
                const Icon = VIEW_ICON[vid];
                const active = activeView === vid;
                return (
                  <button
                    key={vid}
                    type="button"
                    data-nav-view={vid}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => onSelectView(vid)}
                    className={`btn-press inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] transition-colors ${
                      active
                        ? 'bg-[var(--bg-solid)] text-[var(--text-primary)] font-semibold shadow-xs'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Icon className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-[var(--sky-accent)]' : ''}`} />
                    <span>{lang === 'zh' ? VIEW_META[vid].zh : VIEW_META[vid].en}</span>
                    {vid === 'today' && blockingCount > 0 && (
                      <span className="ml-0.5 min-w-[16px] h-[16px] px-1 inline-flex items-center justify-center rounded text-[10px] font-mono bg-[var(--status-err-bg)] text-[var(--status-err)]">
                        {blockingCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>

            {docked && onToggleStageMode && (
              <div
                className="hidden md:inline-flex items-center gap-0.5 p-0.5 rounded-lg subtle-band border border-[var(--border-hairline)]"
                role="group"
                aria-label={tr(lang, 'Stage Lens', '主舞台视图')}
              >
                <button
                  type="button"
                  data-stage-toggle="workbench"
                  onClick={() => onToggleStageMode('workbench')}
                  className={`btn-press px-2 py-1 rounded-md text-[11px] font-medium transition-colors ${
                    stageMode === 'workbench'
                      ? 'bg-[var(--bg-solid)] text-[var(--text-primary)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {tr(lang, 'Diff Stage', '评审舞台')}
                </button>
                <button
                  type="button"
                  data-stage-toggle="canvas"
                  onClick={() => onToggleStageMode('canvas')}
                  title="Ctrl+G"
                  className={`btn-press inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition-colors ${
                    stageMode === 'canvas'
                      ? 'bg-[var(--bg-solid)] text-[var(--sky-accent)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Network className="w-3 h-3" />
                  <span>{tr(lang, 'Topology', '空间拓扑')}</span>
                  <span className="hidden xl:inline font-mono text-[10px] text-[var(--text-muted)]">^G</span>
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {workspaces.length > 0 && (
              <label className="hidden lg:inline-flex items-center gap-1.5 px-2 py-1 rounded-md ghost-btn text-xs">
                <FolderOpen className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                <select
                  aria-label={tr(lang, 'Workspace scope', '项目范围')}
                  value={projectFilter}
                  onChange={(e) => onProjectFilterChange(e.target.value)}
                  className="bg-transparent outline-none text-xs max-w-[130px] cursor-pointer text-[var(--text-primary)]"
                >
                  <option value="">{tr(lang, 'All projects', '全部项目')}</option>
                  {workspaces.map((w) => (
                    <option key={w.path} value={w.path}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {isDemo && (
              <div className="hidden xl:inline-flex items-center gap-1.5 px-2 py-1 rounded-md subtle-band border border-[var(--border-hairline)] text-[11px]">
                <span className="w-1.5 h-1.5 rounded-sm bg-[var(--sky-accent)]" />
                <span className="font-medium text-[var(--text-secondary)]">
                  {tr(lang, 'Interactive Demo Sandbox', '交互式演示沙盒')}
                </span>
                {onResetDemo && (
                  <button
                    type="button"
                    data-action="reset-demo-header"
                    onClick={onResetDemo}
                    aria-label={tr(lang, 'Reset Demo Sandbox', '重置演示沙盒')}
                    className="btn-press ml-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--bg-solid)] border border-[var(--border-hairline)] text-[10px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)]"
                  >
                    <RotateCcw className="w-2.5 h-2.5" />
                    <span>{tr(lang, 'Reset Demo', '重置示例')}</span>
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={onOpenCommand}
              title={tr(lang, 'Quick Search (Ctrl+K)', '快速跳转或搜索 (Ctrl+K)')}
              aria-label={tr(lang, 'Quick Search', '快速搜索')}
              className="btn-press inline-flex items-center gap-1.5 px-2 py-1 rounded-md ghost-btn text-xs"
            >
              <Search className="w-3.5 h-3.5" />
              <span className="hidden xl:inline text-[var(--text-muted)] font-mono text-[10px]">Ctrl K</span>
            </button>

            <button
              type="button"
              id="btnThemeToggle"
              onClick={onToggleTheme}
              title={tr(lang, 'Switch color theme', '切换亮色 / 暗色画布')}
              aria-label={tr(lang, 'Toggle color theme', '切换亮色或暗色主题')}
              className="btn-press p-1.5 rounded-md ghost-btn"
            >
              {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            </button>

            <button
              type="button"
              id="btnLangToggle"
              onClick={onToggleLang}
              aria-label={tr(lang, 'Switch UI language', '切换界面语言')}
              className="btn-press px-2 py-1 rounded-md ghost-btn text-xs font-medium"
            >
              {lang === 'zh' ? 'EN' : '中文'}
            </button>

            <button
              type="button"
              onClick={onOpenDispatch}
              className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium accent-btn shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{tr(lang, 'New Task', '派发任务')}</span>
            </button>
          </div>
        </div>

        <div className="md:hidden px-3 pb-2 flex items-center gap-1.5 overflow-x-auto">
          {VIEW_ORDER.map((vid) => {
            const active = activeView === vid;
            return (
              <button
                key={vid}
                type="button"
                data-mobile-nav={vid}
                aria-current={active ? 'page' : undefined}
                onClick={() => onSelectView(vid)}
                className={`btn-press shrink-0 px-2.5 py-1 rounded-md text-xs ${
                  active ? 'bg-[var(--bg-active)] text-[var(--text-primary)] font-semibold' : 'text-[var(--text-secondary)]'
                }`}
              >
                {lang === 'zh' ? VIEW_META[vid].zh : VIEW_META[vid].en}
              </button>
            );
          })}
        </div>
      </header>

      <main
        className={
          docked
            ? 'flex-1 min-h-0 w-full md:overflow-hidden flex flex-col'
            : 'flex-1 w-full max-w-[1440px] mx-auto px-4 sm:px-6 py-5 sm:py-6'
        }
      >
        {children}
      </main>

      {docked ? (
        <footer className="workbench-statusbar shrink-0 w-full px-3 flex items-center justify-between gap-3 text-[11px] text-[var(--text-muted)]">
          <div className="flex items-center gap-2.5 min-w-0 truncate">
            <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] font-medium">
              <span className={`w-2 h-2 rounded-sm ${sseTone}`} />
              <span>{sseLabel}</span>
            </span>
            <span className="text-[var(--border-strong)]">|</span>
            <span className="font-mono text-[10px]" data-testid="sse-cursor">
              {sseCursor}
            </span>
            <span className="text-[var(--border-strong)]">|</span>
            <span>
              {activeWorktreeCount} {tr(lang, 'worktrees', '活跃分支')}
            </span>
            {tokenSummary && (
              <>
                <span className="hidden sm:inline text-[var(--border-strong)]">|</span>
                <span className="hidden sm:inline truncate">{tokenSummary}</span>
              </>
            )}
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            {isDemo && onResetDemo && (
              <button
                type="button"
                data-action="reset-demo"
                onClick={onResetDemo}
                className="btn-press inline-flex items-center gap-1 px-1.5 py-0.5 rounded ghost-btn text-[10px] font-medium text-[var(--text-primary)]"
              >
                <RotateCcw className="w-2.5 h-2.5" />
                <span>{tr(lang, 'Reset Demo', '重置示例')}</span>
              </button>
            )}
            {onToggleBottomConsole && (
              <button
                type="button"
                data-action="toggle-console"
                onClick={onToggleBottomConsole}
                className={`btn-press hidden md:inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] ${
                  bottomOpen ? 'text-[var(--text-primary)] bg-[var(--bg-subtle)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <PanelBottom className="w-3 h-3" />
                <span>{tr(lang, 'Console', '控制台')}</span>
                <span className="font-mono text-[10px] opacity-75">^J</span>
              </button>
            )}
            <a href={isDemo ? './cockpit.html' : '/cockpit'} className="hidden sm:inline hover:text-[var(--text-primary)] transition-colors">
              {tr(lang, 'Cockpit', '驾驶舱')}
            </a>
            <a href={isDemo ? './legacy.html' : '/?legacy=1'} className="hidden sm:inline hover:text-[var(--text-primary)] transition-colors">
              {tr(lang, 'Classic', '旧版')}
            </a>
          </div>
        </footer>
      ) : (
        <footer className="max-w-[1440px] w-full mx-auto px-4 sm:px-6 py-4 hairline-t flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--text-muted)]">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex items-center gap-2">
              <Activity className={`w-3.5 h-3.5 ${isDemo ? 'text-[var(--sky-accent)]' : 'text-[var(--status-ok)]'}`} />
              {isDemo ? tr(lang, 'Interactive Demo Sandbox', '交互式演示沙盒') : tr(lang, 'Local Service Connected (Port 5290)', '本机服务运行中 (端口 5290)')}
            </span>
            {isDemo && onResetDemo && (
              <button
                type="button"
                data-action="reset-demo-footer"
                onClick={onResetDemo}
                className="btn-press inline-flex items-center gap-1 px-2 py-0.5 rounded-md ghost-btn text-[11px] font-medium text-[var(--text-primary)]"
              >
                <RotateCcw className="w-3 h-3" />
                <span>{tr(lang, 'Reset Demo', '重置示例')}</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-4">
            <a href={isDemo ? './cockpit.html' : '/cockpit'} className="hover:text-[var(--text-primary)] transition-colors">
              {tr(lang, 'Compact Cockpit', '迷你驾驶舱')}
            </a>
            <a href={isDemo ? './legacy.html' : '/?legacy=1'} className="hover:text-[var(--text-primary)] transition-colors">
              {tr(lang, 'Classic Layout', '经典旧版界面')}
            </a>
          </div>
        </footer>
      )}
    </div>
  );
}
