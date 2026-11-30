import { useMemo, useState } from 'react';
import { Columns3, Navigation, RotateCcw, Search, Table2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';
import type { TaskRow } from '../lib/types';

interface TasksViewProps {
  lang: Lang;
  tasks: TaskRow[];
  onOpenTask: (taskId: string) => void;
  onRefresh: () => void;
}

export function TasksView({ lang, tasks, onOpenTask, onRefresh }: TasksViewProps) {
  const [mode, setMode] = useState<'table' | 'kanban'>('table');
  const [query, setQuery] = useState('');
  const [stateFilter, setStateFilter] = useState('all');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      if (stateFilter !== 'all' && t.state !== stateFilter) return false;
      if (!q) return true;
      return (
        t.task_id.toLowerCase().includes(q)
        || t.member.toLowerCase().includes(q)
        || (t.title || '').toLowerCase().includes(q)
        || (t.branch_name || '').toLowerCase().includes(q)
      );
    });
  }, [tasks, query, stateFilter]);

  const quickRetry = async (e: React.MouseEvent, t: TaskRow) => {
    e.stopPropagation();
    try {
      await apiPost('/api/tasks/dispatch', {
        member: t.member,
        project_dir: t.project_dir,
        title: `[Retry] ${t.title}`,
        prompt: t.prompt,
        async: true,
      });
      toast.success(tr(lang, `Re-dispatched to ${t.member}`, `已重派给 ${t.member}`));
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const lanes = [
    { key: 'queued', title: tr(lang, 'Queued', '排队中'), match: (s: string) => ['created', 'dispatching', 'dispatched'].includes(s) },
    { key: 'running', title: tr(lang, 'Running', '执行中'), match: (s: string) => s === 'running' },
    { key: 'attn', title: tr(lang, 'Blocked / Needs You', '阻塞 / 待接管'), match: (s: string) => ['needs_input', 'stalled', 'uncertain', 'failed'].includes(s) },
    { key: 'done', title: tr(lang, 'Completed', '已完成'), match: (s: string) => ['completed', 'cancelled', 'rerouted'].includes(s) },
  ];

  return (
    <div className="space-y-4">
      <div className="surface-panel rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 flex-1">
          <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-hairline)] min-w-[220px] flex-1 max-w-sm">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tr(lang, 'Filter by title, agent, or branch...', '搜索任务标题、Agent 或分支...')}
              className="bg-transparent outline-none text-xs w-full"
            />
          </div>
          <select
            aria-label="Filter state"
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value)}
            className="px-2.5 py-1.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-xs"
          >
            <option value="all">{tr(lang, 'All States', '全部状态')}</option>
            <option value="running">running</option>
            <option value="needs_input">needs_input</option>
            <option value="completed">completed</option>
            <option value="failed">failed</option>
            <option value="stalled">stalled</option>
          </select>
        </div>

        <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-xs">
          <button
            type="button"
            onClick={() => setMode('table')}
            className={`btn-press flex items-center gap-1.5 px-2.5 py-1 rounded-md ${mode === 'table' ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`}
          >
            <Table2 className="w-3.5 h-3.5" />{tr(lang, 'Table', '高密度表')}
          </button>
          <button
            type="button"
            onClick={() => setMode('kanban')}
            className={`btn-press flex items-center gap-1.5 px-2.5 py-1 rounded-md ${mode === 'kanban' ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`}
          >
            <Columns3 className="w-3.5 h-3.5" />{tr(lang, 'Kanban', '看板')}
          </button>
        </div>
      </div>

      {mode === 'table' ? (
        <div className="surface-panel rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="hairline-b bg-[var(--bg-canvas)] text-[11px] text-[var(--text-muted)]">
                  <th className="py-2.5 px-4 font-medium">{tr(lang, 'Task', '任务')}</th>
                  <th className="py-2.5 px-3 font-medium">{tr(lang, 'Agent', 'Agent')}</th>
                  <th className="py-2.5 px-3 font-medium">{tr(lang, 'State', '状态')}</th>
                  <th className="py-2.5 px-3 font-medium">{tr(lang, 'Branch', '分支')}</th>
                  <th className="py-2.5 px-4 font-medium text-right">{tr(lang, 'Actions', '操作')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {filtered.map((t) => (
                  <tr
                    key={t.task_id}
                    tabIndex={0}
                    onClick={() => onOpenTask(t.task_id)}
                    onKeyDown={(e) => e.key === 'Enter' && onOpenTask(t.task_id)}
                    className="table-row-hover cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
                  >
                    <td className="py-2.5 px-4 max-w-[360px]">
                      <div className="font-medium text-[var(--text-primary)] truncate">{t.title || t.task_id}</div>
                      <div className="font-mono text-[10px] text-[var(--text-muted)] truncate">{t.task_id}</div>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[11px]">{t.member}</td>
                    <td className="py-2.5 px-3">
                      <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${
                        t.state === 'completed'
                          ? 'bg-emerald-500/15 text-[var(--status-ok)]'
                          : ['failed', 'needs_input', 'stalled'].includes(t.state)
                            ? 'bg-red-500/15 text-[var(--status-err)]'
                            : 'bg-amber-500/15 text-[var(--status-warn)]'
                      }`}>
                        {t.state}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[11px] text-[var(--text-secondary)] max-w-[200px] truncate">
                      {t.branch_name || '-'}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <div className="row-actions inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); onOpenTask(t.task_id); }}
                          className="px-2 py-0.5 rounded border border-[var(--border-hairline)] hover:bg-[var(--bg-active)] text-[11px]"
                        >
                          <Navigation className="w-3 h-3 inline mr-1" />{tr(lang, 'Steer', '纠偏/详情')}
                        </button>
                        {['failed', 'stalled', 'cancelled'].includes(t.state) && (
                          <button
                            type="button"
                            onClick={(e) => quickRetry(e, t)}
                            className="px-2 py-0.5 rounded border border-[var(--border-hairline)] hover:bg-[var(--bg-active)] text-[11px]"
                          >
                            <RotateCcw className="w-3 h-3 inline mr-1" />{tr(lang, 'Retry', '重派')}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
          {lanes.map((lane) => {
            const list = filtered.filter((t) => lane.match(t.state));
            return (
              <div key={lane.key} className="surface-panel rounded-xl p-3 space-y-2.5">
                <div className="flex items-center justify-between text-xs font-semibold">
                  <span>{lane.title}</span>
                  <span className="font-mono text-[11px] px-1.5 rounded bg-[var(--bg-elevated)]">{list.length}</span>
                </div>
                <div className="space-y-2 max-h-[540px] overflow-y-auto">
                  {list.map((t) => (
                    <button
                      key={t.task_id}
                      type="button"
                      onClick={() => onOpenTask(t.task_id)}
                      className="w-full text-left p-2.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] hover:border-[var(--border-strong)] transition-colors space-y-1"
                    >
                      <div className="flex items-center justify-between text-[10px] font-mono text-[var(--text-muted)]">
                        <span>{t.member}</span>
                        <span>{t.state}</span>
                      </div>
                      <div className="text-xs font-medium text-[var(--text-primary)] line-clamp-2">{t.title || t.task_id}</div>
                      {t.branch_name && <div className="font-mono text-[10px] text-[var(--text-muted)] truncate">{t.branch_name}</div>}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
