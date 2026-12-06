import { useState } from 'react';
import { Navigation, Send } from 'lucide-react';
import { ActionButton } from './ui';
import { apiPost } from '../lib/api';
import { useApiAction } from '../lib/hooks';
import { formatStateLabel, type Lang, tr } from '../lib/i18n';
import type { HandoffContractRow, SteerNote, TaskRow } from '../lib/types';

export function useTaskActions(lang: Lang, task: TaskRow | null, onRefresh: () => void, sourceLabel: string) {
  const { busy, run } = useApiAction();
  const resolve = () =>
    task && void run(
      () => apiPost('/api/tasks/resolve', { task_id: task.task_id, resolution: task.state === 'needs_input' ? 'completed' : 'acknowledged', note: `Resolved cleanly from ${sourceLabel}` }),
      { key: 'resolve', success: tr(lang, 'Task updated', '任务状态已更新'), onSuccess: onRefresh },
    );
  const retry = (onAfter?: () => void) =>
    task && void run(
      () => apiPost('/api/tasks/dispatch', { member: task.member, project_dir: task.project_dir, title: task.title, prompt: task.prompt, batch_id: task.batch_id || undefined, async: true }),
      {
        key: 'retry',
        success: tr(lang, `Re-dispatched to ${task.member}`, `已重新派给 ${task.member}`),
        onSuccess: () => {
          onRefresh();
          onAfter?.();
        },
      },
    );
  const cancel = (onAfter?: () => void) =>
    task && void run(
      () => apiPost('/api/tasks/cancel', { task_id: task.task_id, reason: `Cancelled by operator from ${sourceLabel}` }),
      {
        key: 'cancel',
        success: tr(lang, 'Task cancelled', '已发送终止信号'),
        onSuccess: () => {
          onAfter?.();
          onRefresh();
        },
      },
    );
  return { busy, run, resolve, retry, cancel };
}

export function SteeringSection({ lang, taskId, notes, variant = 'inspector', onOpenDispatch, onRefetch }: {
  lang: Lang;
  taskId: string | null;
  notes: SteerNote[];
  variant?: 'inspector' | 'drawer';
  onOpenDispatch?: () => void;
  onRefetch: () => void;
}) {
  const [priority, setPriority] = useState<'normal' | 'high' | 'urgent'>('high');
  const [text, setText] = useState('');
  const { busy, run } = useApiAction();
  const isDrawer = variant === 'drawer';

  const sendSteer = (e: React.FormEvent) => {
    e.preventDefault();
    const msg = text.trim();
    if (!msg) return;
    if (!taskId) {
      onOpenDispatch?.();
      return;
    }
    void run(() => apiPost('/api/tasks/steer', { task_id: taskId, priority, actor: 'operator', instruction: msg }), {
      key: 'steer',
      success: tr(lang, 'Mid-flight steer queued', '已下发实时纠偏指令'),
      onSuccess: () => {
        setText('');
        onRefetch();
      },
    });
  };

  const ackSteer = (id: string) =>
    run(() => apiPost('/api/v4/steering/ack', { steering_id: id }), { key: `ack:${id}`, success: tr(lang, 'Marked acknowledged', '已标记签收'), onSuccess: onRefetch });

  const pLabel = (p: string) => (p === 'urgent' ? tr(lang, 'Urgent', '紧急') : p === 'high' ? tr(lang, 'High', '优先') : tr(lang, 'Normal', '常规'));
  const selectEl = (
    <select aria-label={tr(lang, 'Steer priority', '纠偏优先级')} value={priority} onChange={(e) => setPriority(e.target.value as 'normal' | 'high' | 'urgent')} className={isDrawer ? 'px-2.5 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-xs' : 'px-1.5 py-0.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[10px]'}>
      <option value="urgent">{tr(lang, 'Urgent', '紧急')}</option>
      <option value="high">{tr(lang, 'High', '优先')}</option>
      <option value="normal">{tr(lang, 'Normal', '常规')}</option>
    </select>
  );

  return (
    <section className={isDrawer ? 'subtle-band rounded-2xl p-4 space-y-3 text-xs' : 'space-y-2 pb-3 border-b border-[var(--border-hairline)]'}>
      <div className="flex items-center justify-between gap-2">
        <span className={isDrawer ? 'flex items-center gap-2 font-semibold text-[var(--text-primary)]' : 'font-semibold text-[11px] text-[var(--text-primary)]'}>
          {isDrawer && <Navigation className="w-3.5 h-3.5 text-[var(--accent-primary)]" />}
          {isDrawer ? tr(lang, 'Mid-Flight Note (Steer without restarting)', '中途给助手递纸条（不用停掉重来）') : tr(lang, 'Mid-Flight Steering', '实时加塞纠偏')}
        </span>
        {!isDrawer && selectEl}
      </div>

      {isDrawer ? (
        <form onSubmit={sendSteer} className="flex gap-2">
          {selectEl}
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder={tr(lang, 'Add constraint or course-correction...', '补充要求、提醒避坑或调整方向...')} className="flex-1 px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-xs" />
          <ActionButton type="submit" variant="accent" size="sm" disabled={busy || !text.trim()} className="shrink-0">{tr(lang, 'Send', '发送')}</ActionButton>
        </form>
      ) : (
        <form onSubmit={sendSteer} className="space-y-1.5">
          <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={taskId ? tr(lang, 'Append guidance to active run...', '输入中途纠偏要求，不中断执行即刻排队生效...') : tr(lang, 'Select a task first or describe a new task...', '先选中运行中任务即可追加指令...')} className="w-full px-2.5 py-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-canvas)] text-[12px] text-[var(--text-primary)] outline-none resize-none" />
          <ActionButton type="submit" variant="accent" size="sm" icon={<Send className="w-3 h-3" />} disabled={busy || (Boolean(taskId) && !text.trim())} className="w-full">
            {taskId ? tr(lang, 'Queue Steering Note', '发送纠偏指令') : tr(lang, 'Dispatch New Task', '去派发新任务')}
          </ActionButton>
        </form>
      )}

      {notes.length > 0 && (
        <div className="space-y-1.5 max-h-36 overflow-y-auto pt-1">
          {notes.slice(0, 5).map((n) => (
            <div key={n.steering_id} className={isDrawer ? 'p-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-hairline)] flex items-center justify-between gap-2' : 'p-2 rounded bg-[var(--bg-subtle)] space-y-1'}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-[var(--text-muted)]">
                  <span>[{pLabel(n.priority)}] {formatStateLabel(lang, n.status)}</span>
                  {!isDrawer && n.status === 'pending' && (
                    <button type="button" onClick={() => ackSteer(n.steering_id)} className="text-[var(--sky-accent)] hover:underline">{tr(lang, 'Ack', '签收')}</button>
                  )}
                </div>
                <p className="text-[11px] text-[var(--text-primary)] leading-snug break-words mt-0.5">{n.instruction}</p>
              </div>
              {isDrawer && n.status === 'pending' && <ActionButton variant="ghost" size="xs" onClick={() => ackSteer(n.steering_id)} className="shrink-0">{tr(lang, 'Mark Seen', '已读')}</ActionButton>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function HandoffsList({ lang, handoffs, showFiles = false }: { lang: Lang; handoffs: HandoffContractRow[]; showFiles?: boolean }) {
  if (handoffs.length === 0) return <p className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'No handoff contracts attached to this task.', '当前任务暂无关联交接契约。')}</p>;
  return (
    <div className="space-y-1.5">
      {handoffs.map((h) => (
        <div key={h.contract_id} className="p-2 rounded-lg bg-[var(--bg-subtle)] space-y-1">
          <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
            <span className="truncate text-[var(--text-primary)]">{h.from_task_id} {'->'} {h.to_task_id || 'next'}</span>
            <span className={h.validation_status === 'valid' ? 'text-[var(--status-ok)]' : 'text-[var(--status-warn)]'}>{formatStateLabel(lang, h.validation_status)}</span>
          </div>
          {showFiles && <div className="text-[11px] text-[var(--text-secondary)]">{tr(lang, 'Files', '涉及文件')}: {(h.files_touched || []).join(', ') || tr(lang, 'none', '无')}</div>}
          {(h.contract_changes || []).slice(0, 2).map((chg, idx) => <p key={idx} className="text-[11px] text-[var(--text-secondary)] leading-snug">{chg}</p>)}
          {Array.isArray(h.validation_errors) && h.validation_errors.length > 0 && <div className="text-[11px] text-[var(--status-err)]">{h.validation_errors.join(' | ')}</div>}
        </div>
      ))}
    </div>
  );
}
