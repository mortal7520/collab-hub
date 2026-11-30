import { useEffect } from 'react';
import { Command } from 'cmdk';
import { Activity, ArrowRight, Globe, Moon, Play, Search, ShieldCheck, Sun } from 'lucide-react';
import { Lang, tr, VIEW_META, ViewId } from '../lib/i18n';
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
      className="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] px-4 bg-black/55"
      onClick={() => onOpenChange(false)}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="surface-elevated rounded-xl w-full max-w-xl shadow-2xl overflow-hidden"
      >
        <Command label="Command Menu">
          <div className="flex items-center gap-2.5 px-3.5 py-2.5 hairline-b">
            <Search className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
            <Command.Input
              autoFocus
              placeholder={tr(lang, 'Jump to view, task, or command...', '跳转视图、搜任务或执行快捷操作...')}
              className="text-sm placeholder:text-[var(--text-muted)]"
            />
            <kbd className="text-[11px] font-mono px-1.5 py-0.5 rounded border border-[var(--border-hairline)] text-[var(--text-muted)]">
              ESC
            </kbd>
          </div>
          <Command.List className="max-h-80 overflow-y-auto p-2 space-y-2 text-xs">
            <Command.Empty className="py-6 text-center text-[var(--text-muted)]">
              {tr(lang, 'No matching command or task.', '没有匹配的页面或任务')}
            </Command.Empty>

            <Command.Group heading={tr(lang, 'Actions', '快捷操作')} className="text-[11px] text-[var(--text-muted)] px-2">
              <Command.Item
                value="dispatch new background task 派发"
                onSelect={() => { onOpenChange(false); onOpenDispatch(); }}
                className="flex items-center justify-between px-2.5 py-2 rounded-md text-[var(--text-primary)] mt-1"
              >
                <span className="flex items-center gap-2"><Play className="w-3.5 h-3.5" />{tr(lang, 'Dispatch New Task', '派发新任务')}</span>
                <span className="font-mono text-[10px] text-[var(--text-muted)]">CTA</span>
              </Command.Item>
              <Command.Item
                value="probe all agents 探活 agent"
                onSelect={() => { onOpenChange(false); onProbeAll(); }}
                className="flex items-center justify-between px-2.5 py-2 rounded-md text-[var(--text-primary)]"
              >
                <span className="flex items-center gap-2"><Activity className="w-3.5 h-3.5" />{tr(lang, 'Live Probe All Agents', '探活全部 Agent')}</span>
              </Command.Item>
              <Command.Item
                value="toggle theme light dark 切换深浅色主题"
                onSelect={() => { onOpenChange(false); onToggleTheme(); }}
                className="flex items-center justify-between px-2.5 py-2 rounded-md text-[var(--text-primary)]"
              >
                <span className="flex items-center gap-2">
                  {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
                  {tr(lang, 'Switch Color Theme', '切换深色 / 浅色模式')}
                </span>
              </Command.Item>
              <Command.Item
                value="switch language english chinese 中英文切换"
                onSelect={() => { onOpenChange(false); onToggleLang(); }}
                className="flex items-center justify-between px-2.5 py-2 rounded-md text-[var(--text-primary)]"
              >
                <span className="flex items-center gap-2"><Globe className="w-3.5 h-3.5" />{tr(lang, 'Switch UI Language (EN / ZH)', '切换中 / 英文界面')}</span>
              </Command.Item>
            </Command.Group>

            <Command.Group heading={tr(lang, 'Views', '工作台视图')} className="text-[11px] text-[var(--text-muted)] px-2">
              {(Object.keys(VIEW_META) as ViewId[]).map((vid) => (
                <Command.Item
                  key={vid}
                  value={`${vid} ${VIEW_META[vid].en} ${VIEW_META[vid].zh}`}
                  onSelect={() => { onOpenChange(false); onNavigate(vid); }}
                  className="flex items-center justify-between px-2.5 py-1.5 rounded-md text-[var(--text-primary)]"
                >
                  <span className="flex items-center gap-2">
                    <ArrowRight className="w-3 h-3 text-[var(--text-muted)]" />
                    {lang === 'zh' ? VIEW_META[vid].zh : VIEW_META[vid].en}
                  </span>
                  <kbd className="font-mono text-[10px] text-[var(--text-muted)]">{VIEW_META[vid].shortcut}</kbd>
                </Command.Item>
              ))}
            </Command.Group>

            {tasks.length > 0 && (
              <Command.Group heading={tr(lang, 'Recent Tasks', '最近任务')} className="text-[11px] text-[var(--text-muted)] px-2">
                {tasks.slice(0, 8).map((t) => (
                  <Command.Item
                    key={t.task_id}
                    value={`${t.task_id} ${t.member} ${t.title} ${t.state}`}
                    onSelect={() => { onOpenChange(false); onOpenTask(t); }}
                    className="flex items-center justify-between px-2.5 py-1.5 rounded-md text-[var(--text-primary)]"
                  >
                    <span className="flex items-center gap-2 truncate">
                      <ShieldCheck className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                      <span className="font-mono text-[var(--text-muted)]">[{t.member}]</span>
                      <span className="truncate">{t.title || t.task_id}</span>
                    </span>
                    <span className="font-mono text-[10px] text-[var(--text-secondary)] shrink-0">{t.state}</span>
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
