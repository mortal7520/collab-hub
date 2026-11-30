import { useEffect } from 'react';
import { Command } from 'cmdk';
import { Activity, ArrowRight, Globe, Moon, Play, Search, Sun } from 'lucide-react';
import { Lang, tr, VIEW_META, VIEW_ORDER, ViewId } from '../lib/i18n';
import type { TaskRow } from '../lib/types';

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lang: Lang;
  theme: 'dark' | 'light';
  tasks: TaskRow[];
  onNavigate: (view: ViewId) => void;
  onOpenTask: (task: TaskRow) => void;
  onOpenDispatch: () => void;
  onProbeAll: () => void;
  onToggleTheme: () => void;
  onToggleLang: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  lang,
  theme,
  tasks,
  onNavigate,
  onOpenTask,
  onOpenDispatch,
  onProbeAll,
  onToggleTheme,
  onToggleLang,
}: CommandPaletteProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onOpenChange(!open);
      } else if (e.key === 'Escape' && open) {
        onOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onOpenChange]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] px-4 bg-black/45 backdrop-blur-[2px]"
      onClick={() => onOpenChange(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={tr(lang, 'Command Menu', '命令面板')}
        onClick={(e) => e.stopPropagation()}
        className="paper-card rounded-2xl w-full max-w-xl overflow-hidden"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        <Command label="Command Menu">
          <div className="flex items-center gap-3 px-4 py-3 hairline-b">
            <Search className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
            <Command.Input
              autoFocus
              placeholder={tr(lang, 'Jump to page, search task, or run action...', '搜索页面、任务标题或常用操作...')}
              className="text-sm placeholder:text-[var(--text-muted)]"
            />
            <kbd className="text-[11px] font-mono px-2 py-0.5 rounded-md border border-[var(--border-hairline)] text-[var(--text-muted)]">
              ESC
            </kbd>
          </div>

          <Command.List className="max-h-80 overflow-y-auto p-2.5 space-y-2 text-[13px]">
            <Command.Empty className="py-8 text-center text-[var(--text-muted)]">
              {tr(lang, 'No matching page or task.', '没有找到匹配的结果')}
            </Command.Empty>

            <Command.Group heading={tr(lang, 'Quick Actions', '常用操作')} className="text-[11px] text-[var(--text-muted)] px-2">
              <Command.Item
                value="dispatch new task 派发新任务"
                onSelect={() => { onOpenChange(false); onOpenDispatch(); }}
                className="flex items-center justify-between px-3 py-2 rounded-lg text-[var(--text-primary)] mt-1"
              >
                <span className="flex items-center gap-2.5"><Play className="w-3.5 h-3.5 text-[var(--accent-primary)]" />{tr(lang, 'Dispatch New Task', '派发新任务')}</span>
              </Command.Item>
              <Command.Item
                value="probe check agent health 检测助手状态"
                onSelect={() => { onOpenChange(false); onProbeAll(); }}
                className="flex items-center justify-between px-3 py-2 rounded-lg text-[var(--text-primary)]"
              >
                <span className="flex items-center gap-2.5"><Activity className="w-3.5 h-3.5 text-[var(--status-ok)]" />{tr(lang, 'Refresh Agent Health', '刷新所有助手在线状态')}</span>
              </Command.Item>
              <Command.Item
                value="toggle theme light dark 切换暖白深色主题"
                onSelect={() => { onOpenChange(false); onToggleTheme(); }}
                className="flex items-center justify-between px-3 py-2 rounded-lg text-[var(--text-primary)]"
              >
                <span className="flex items-center gap-2.5">
                  {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
                  {tr(lang, 'Switch Color Theme', '切换暖白 / 深色界面')}
                </span>
              </Command.Item>
              <Command.Item
                value="switch language english chinese 中英文切换"
                onSelect={() => { onOpenChange(false); onToggleLang(); }}
                className="flex items-center justify-between px-3 py-2 rounded-lg text-[var(--text-primary)]"
              >
                <span className="flex items-center gap-2.5"><Globe className="w-3.5 h-3.5" />{tr(lang, 'Switch UI Language (EN / ZH)', '切换中 / 英文')}</span>
              </Command.Item>
            </Command.Group>

            <Command.Group heading={tr(lang, 'Pages', '页面导航')} className="text-[11px] text-[var(--text-muted)] px-2">
              {VIEW_ORDER.map((vid) => (
                <Command.Item
                  key={vid}
                  value={`${vid} ${VIEW_META[vid].en} ${VIEW_META[vid].zh}`}
                  onSelect={() => { onOpenChange(false); onNavigate(vid); }}
                  className="flex items-center justify-between px-3 py-2 rounded-lg text-[var(--text-primary)]"
                >
                  <span className="flex items-center gap-2.5">
                    <ArrowRight className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                    {lang === 'zh' ? VIEW_META[vid].zh : VIEW_META[vid].en}
                  </span>
                  <kbd className="font-mono text-[11px] text-[var(--text-muted)]">{VIEW_META[vid].shortcut}</kbd>
                </Command.Item>
              ))}
            </Command.Group>

            {tasks.length > 0 && (
              <Command.Group heading={tr(lang, 'Recent Tasks', '最近任务')} className="text-[11px] text-[var(--text-muted)] px-2">
                {tasks.slice(0, 8).map((t) => (
                  <Command.Item
                    key={t.task_id}
                    value={`${t.task_id} ${t.member} ${t.title}`}
                    onSelect={() => { onOpenChange(false); onOpenTask(t); }}
                    className="flex items-center justify-between px-3 py-2 rounded-lg text-[var(--text-primary)]"
                  >
                    <span className="truncate pr-2">{t.title || t.task_id}</span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)] shrink-0">{t.member}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
          </Command.List>
        </Command>
      </div>
    </div>
  );
}
