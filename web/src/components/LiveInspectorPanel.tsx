import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, Navigation, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { apiGet, apiPost } from '../lib/api';
import { formatStateLabel, Lang, tr } from '../lib/i18n';
import type { HerdRow } from '../lib/types';

interface LiveInspectorPanelProps {
  lang: Lang;
  agent: HerdRow | null;
  onOpenTask: (taskId: string) => void;
  onOpenDispatch: () => void;
  onRefresh: () => void;
}

type SteerItem = {
  steering_id: string;
  priority: string;
  instruction: string;
  status: string;
  created_at: string;
};

export function LiveInspectorPanel({
  lang,
  agent,
  onOpenTask,
  onOpenDispatch,
  onRefresh,
}: LiveInspectorPanelProps) {
  const [steerInput, setSteerInput] = useState('');
  const [sending, setSending] = useState(false);

  const taskId = agent?.current_task_id || null;

  const steerQuery = useQuery({
    queryKey: ['task-steering', taskId],
    queryFn: () => apiGet<{ notes: SteerItem[] }>(`/api/v4/steering?task_id=${encodeURIComponent(taskId!)}`),
    enabled: Boolean(taskId),
  });

  const notes = steerQuery.data?.notes || [];

  const submitSteer = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = steerInput.trim();
    if (!text) return;
    if (!taskId) {
      toast.info(tr(lang, 'No active task on this agent yet; dispatching a new task instead.', '当前助手暂无活跃任务，请直接派发新任务'));
      onOpenDispatch();
      return;
    }
    setSending(true);
    try {
      await apiPost('/api/tasks/steer', {
        task_id: taskId,
        priority: 'high',
        actor: 'operator',
        instruction: text,
      });
      toast.success(tr(lang, 'Constraint injected mid-flight', '实时纠偏纸条已送达'));
      setSteerInput('');
      steerQuery.refetch();
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setSending(false);
    }
  };

  return (
    <aside className="glass-surface rounded-3xl p-5 flex flex-col justify-between gap-4 h-full" aria-label="Agent Node Inspector">
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-3 pb-3.5 hairline-b">
          <div className="min-w-0">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--status-info)]">
              {tr(lang, 'Selected Node', '节点实时详情')}
            </div>
            <h2 className="text-lg font-bold text-[var(--text-primary)] truncate mt-0.5">
              {agent ? (agent.name || agent.member) : tr(lang, 'No Agent', '未选定助手')}
            </h2>
            {agent?.branch && (
              <div className="text-xs font-mono text-[var(--text-muted)] truncate mt-0.5">{agent.branch}</div>
            )}
          </div>
          {agent && (
            <span className="text-[11px] font-semibold px-2.5 py-1 rounded-lg subtle-band text-[var(--text-primary)] shrink-0">
              {formatStateLabel(lang, agent.status)}
            </span>
          )}
        </div>

        {agent ? (
          <>
            <div className="rounded-2xl subtle-band border border-[var(--border-hairline)] p-3.5 space-y-2">
              <div className="text-[11px] font-semibold text-[var(--text-muted)]">
                {tr(lang, 'Current Activity', '当前动作摘要')}
              </div>
              <p className="text-xs text-[var(--text-primary)] leading-relaxed break-words">
                {agent.one_liner || tr(lang, 'Standing by', '等待新任务指令')}
              </p>
              <div className="pt-1 flex items-center justify-between gap-2 text-[11px] font-mono text-[var(--text-muted)]">
                <span>
                  {tr(lang, 'Steps', '步骤')} {agent.step_pips?.done ?? 0}/{agent.step_pips?.total ?? 1}
                </span>
                {taskId ? (
                  <button
                    type="button"
                    onClick={() => onOpenTask(taskId)}
                    className="inline-flex items-center gap-1 font-sans font-medium text-[var(--status-info)] hover:underline"
                  >
                    {tr(lang, 'Full logs & drawer', '打开抽屉看日志')}
                    <ArrowUpRight className="w-3 h-3" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={onOpenDispatch}
                    className="inline-flex items-center gap-1 font-sans font-medium text-[var(--status-info)] hover:underline"
                  >
                    <Plus className="w-3 h-3" />
                    {tr(lang, 'Assign work', '派个新任务')}
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                {tr(lang, `Steer History (${notes.length})`, `已注入纸条记录 (${notes.length})`)}
              </div>
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {notes.length === 0 ? (
                  <div className="text-xs text-[var(--text-muted)] px-3 py-2.5 rounded-xl subtle-band">
                    {taskId
                      ? tr(lang, 'No steering note added yet.', '当前任务暂无追加纸条')
                      : tr(lang, 'Select a running task node to inject notes.', '选定正在运行任务的节点即可实时纠偏')}
                  </div>
                ) : (
                  notes.map((n) => (
                    <div
                      key={n.steering_id}
                      className="text-xs px-3 py-2 rounded-xl bg-[var(--status-warn-bg)] text-[var(--text-primary)] border border-[var(--status-warn)]/25"
                    >
                      <div className="text-[10px] font-mono text-[var(--status-warn)] uppercase mb-0.5">
                        {n.priority} / {formatStateLabel(lang, n.status)}
                      </div>
                      <div className="break-words">{n.instruction}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </>
        ) : (
          <div className="text-xs text-[var(--text-muted)] py-8 text-center">
            {tr(lang, 'Click any assistant node on the canvas.', '点击左侧画布上的任意助手节点查看实时状态。')}
          </div>
        )}
      </div>

      {/* Working Mid-Flight Steer Console */}
      <form onSubmit={submitSteer} className="pt-3.5 hairline-t space-y-2.5">
        <div className="flex items-center justify-between text-xs">
          <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <Navigation className="w-3.5 h-3.5 text-[var(--sky-accent)]" />
            {tr(lang, 'Mid-Flight Steer Note', '中途递纸条纠偏')}
          </span>
          <span className="text-[11px] text-[var(--text-muted)]">
            {tr(lang, 'No restart needed', '无需重启当前会话')}
          </span>
        </div>

        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setSteerInput(tr(lang, 'Run full test suite and report exit code', '改完请跑全量单测并附上退出码'))}
            className="text-[11px] px-2.5 py-1 rounded-lg subtle-band hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
          >
            {tr(lang, 'Require tests', '加单测回执')}
          </button>
          <button
            type="button"
            onClick={() => setSteerInput(tr(lang, 'Keep zero external CDNs and existing API compatibility', '严格保持零外链 CDN 与现有接口兼容'))}
            className="text-[11px] px-2.5 py-1 rounded-lg subtle-band hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
          >
            {tr(lang, 'Zero CDN rule', '严守零外链')}
          </button>
        </div>

        <div className="flex gap-2">
          <input
            value={steerInput}
            onChange={(e) => setSteerInput(e.target.value)}
            placeholder={tr(lang, 'Inject constraint to selected agent...', '给选中的助手补充一条高优约束...')}
            className="flex-1 text-xs px-3 py-2 rounded-xl bg-[var(--bg-solid)] border border-[var(--border-hairline)] outline-none focus:border-[var(--sky-accent)]"
          />
          <button
            type="submit"
            disabled={sending}
            className="btn-press px-3.5 py-2 rounded-xl sky-btn text-xs font-semibold shrink-0"
          >
            {tr(lang, 'Send', '发送')}
          </button>
        </div>
      </form>
    </aside>
  );
}
