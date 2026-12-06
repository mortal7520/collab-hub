import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Activity, ArrowDownToLine, ChevronDown, GitFork, Layers, ListTree, Search, Terminal } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { ActionButton, Badge, SelectableRow, TabBar, type Tone } from './ui';
import { apiPost } from '../lib/api';
import { stopAnd, useApiAction, usePollingResource } from '../lib/hooks';
import { formatRelativeTime, type Lang, tr } from '../lib/i18n';
import type { ForkCheckpointResponse, TaskStepRow, TaskStepStats, TraceStep } from '../lib/types';
import { useTaskLogs } from '../lib/useTaskLogs';
import { type BottomTab, useWorkbenchStore } from '../stores/useWorkbenchStore';

const stepTone = (kind: string, status: string): Tone =>
  status === 'error' || kind === 'error' ? 'err' : kind === 'test_run' ? 'ok' : kind === 'file_edit' ? 'info' : kind === 'tool_call' ? 'warn' : 'neutral';

export function LiveConsoleDock({ lang, taskId, onSelectTask, onForked, onCollapse }: {
  lang: Lang;
  taskId: string | null;
  onSelectTask?: (taskId: string) => void;
  onForked?: (res: ForkCheckpointResponse) => void;
  onCollapse?: () => void;
}) {
  const qc = useQueryClient();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [followTail, setFollowTail] = useState(true);
  const [fork, setFork] = useState<{ step: TraceStep; prompt: string; member: string; steering: string } | null>(null);
  const { busy: forkBusy, run } = useApiAction();

  const wb = useWorkbenchStore(useShallow((s) => ({ bottomTab: s.bottomTab, setBottomTab: s.setBottomTab, logStreamFilter: s.logStreamFilter, setLogStreamFilter: s.setLogStreamFilter, logSearch: s.logSearch, setLogSearch: s.setLogSearch, recentEvents: s.recentEvents })));
  const { logs: rawLogs, isLoading: logsLoading } = useTaskLogs(taskId);
  const enc = taskId ? encodeURIComponent(taskId) : '';
  const stepsQ = usePollingResource<{ steps: TaskStepRow[]; stats: TaskStepStats }>(['v5-task-steps', taskId], `/api/v5/tasks/steps?task_id=${enc}&limit=200`, { enabled: Boolean(taskId && wb.bottomTab === 'steps'), staleTime: 10000, retry: false });
  const traceQ = usePollingResource<{ steps: TraceStep[] }>(['v5-trace-replay', taskId], taskId ? `/api/v4/trace-replay?task_id=${enc}` : '/api/v4/trace-replay', { enabled: wb.bottomTab === 'trace', staleTime: 15000, retry: false });

  const filteredLogs = useMemo(() => {
    const q = wb.logSearch.trim().toLowerCase();
    return rawLogs.filter((e) => (wb.logStreamFilter === 'all' || e.stream === wb.logStreamFilter) && (!q || e.text.toLowerCase().includes(q)));
  }, [rawLogs, wb.logStreamFilter, wb.logSearch]);

  const rowVirtualizer = useVirtualizer({ count: wb.bottomTab === 'logs' ? filteredLogs.length : 0, getScrollElement: () => scrollRef.current, estimateSize: () => 22, overscan: 14 });
  useEffect(() => {
    if (wb.bottomTab === 'logs' && followTail && filteredLogs.length > 0) rowVirtualizer.scrollToIndex(filteredLogs.length - 1, { align: 'end' });
  }, [wb.bottomTab, followTail, filteredLogs.length, rowVirtualizer]);

  const submitFork = (e: React.FormEvent) => {
    e.preventDefault();
    if (!fork?.step.task_id) return;
    void run(() => apiPost<ForkCheckpointResponse>('/api/v4/trace-replay/fork', { source_task_id: fork.step.task_id, from_step: `${fork.step.kind}:${fork.step.actor}`, override_member: fork.member.trim() || undefined, override_prompt: fork.prompt.trim() || undefined, inject_steering: fork.steering.trim() || undefined }), {
      key: 'fork',
      success: (res) => res.checkpoint_sha ? tr(lang, `Forked at checkpoint ${res.checkpoint_sha.slice(0, 7)}`, `已基于检查点 ${res.checkpoint_sha.slice(0, 7)} 拉起平行工作树`) : tr(lang, 'Forked checkpoint task created', '已拉起因果检查点分支任务'),
      onSuccess: (res) => {
        setFork(null);
        for (const k of ['overview', 'v5-topology', 'v5-trace-replay']) qc.invalidateQueries({ queryKey: [k] });
        onForked?.(res);
        if (res?.task?.task_id) onSelectTask?.(res.task.task_id);
      },
    });
  };

  const tabs = [
    { id: 'logs' as BottomTab, icon: Terminal, label: tr(lang, 'Live Logs', '实时输出流'), badge: rawLogs.length, badgeTestId: 'console-log-count' },
    { id: 'steps' as BottomTab, icon: Layers, label: tr(lang, 'Steps', '执行步骤'), badge: stepsQ.data?.stats?.total },
    { id: 'trace' as BottomTab, icon: ListTree, label: tr(lang, 'Trace & Fork', '因果回溯') },
    { id: 'events' as BottomTab, icon: Activity, label: tr(lang, 'Events', '事件流'), badge: wb.recentEvents.length },
  ];
  const traceSteps = traceQ.data?.steps || [];
  const taskSteps = stepsQ.data?.steps || [];
  const forkInputCls = 'px-2 py-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-solid)] text-[11px]';

  return (
    <section className="workbench-pane h-full flex flex-col overflow-hidden text-xs" data-testid="live-console-dock">
      <div className="px-3 py-1.5 hairline-b flex flex-wrap items-center justify-between gap-2 shrink-0 bg-[var(--bg-solid)]">
        <TabBar items={tabs} value={wb.bottomTab} onChange={wb.setBottomTab} ariaLabel={tr(lang, 'Console views', '控制台视图')} variant="compact" dataAttr="data-console-tab" />
        <div className="flex items-center gap-1.5">
          {wb.bottomTab === 'logs' && (
            <>
              <div className="inline-flex items-center p-0.5 rounded subtle-band border border-[var(--border-hairline)] text-[10px]">
                {(['all', 'stdout', 'stderr'] as const).map((mode) => (
                  <button key={mode} type="button" onClick={() => wb.setLogStreamFilter(mode)} className={`px-1.5 py-0.5 rounded ${wb.logStreamFilter === mode ? 'bg-[var(--bg-solid)] text-[var(--text-primary)] font-medium' : 'text-[var(--text-muted)]'}`}>{mode}</button>
                ))}
              </div>
              <label className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
                <Search className="w-3 h-3 text-[var(--text-muted)]" />
                <input type="text" value={wb.logSearch} onChange={(e) => wb.setLogSearch(e.target.value)} placeholder={tr(lang, 'Filter logs...', '过滤日志...')} className="bg-transparent outline-none text-[11px] w-28 sm:w-36 text-[var(--text-primary)]" />
              </label>
              <button type="button" onClick={() => setFollowTail((v) => !v)} title={tr(lang, 'Auto-follow tail', '自动滚动到最新行')} className={`btn-press inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] ${followTail ? 'bg-[var(--bg-active)] text-[var(--sky-accent)]' : 'ghost-btn'}`}>
                <ArrowDownToLine className="w-3 h-3" /><span>{tr(lang, 'Follow', '跟随')}</span>
              </button>
            </>
          )}
          {onCollapse && (
            <button type="button" onClick={onCollapse} title={tr(lang, 'Collapse console (Ctrl+J)', '收起控制台 (Ctrl+J)')} aria-label={tr(lang, 'Collapse console', '收起控制台')} className="btn-press p-1 rounded ghost-btn">
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {wb.bottomTab === 'trace' && fork && (
        <form onSubmit={submitFork} className="px-3 py-2 hairline-b bg-[var(--bg-subtle)] flex flex-wrap items-center gap-2 shrink-0" data-testid="fork-composer">
          <span className="font-mono text-[11px] font-semibold text-[var(--sky-accent)]">Fork {fork.step.task_id}</span>
          <input type="text" value={fork.member} onChange={(e) => setFork((p) => p && { ...p, member: e.target.value })} placeholder={tr(lang, 'Agent (optional)', '指定成员(可留空)')} className={`w-28 ${forkInputCls}`} />
          <input type="text" data-input="fork-prompt" value={fork.prompt} onChange={(e) => setFork((p) => p && { ...p, prompt: e.target.value })} placeholder={tr(lang, 'Override prompt (optional)...', '覆盖分支提示词(可留空)...')} className={`flex-1 min-w-[160px] ${forkInputCls}`} />
          <input type="text" data-input="fork-steering" value={fork.steering} onChange={(e) => setFork((p) => p && { ...p, steering: e.target.value })} placeholder={tr(lang, 'Initial steering note...', '初始纠偏说明(可选)...')} className={`w-44 ${forkInputCls}`} />
          <ActionButton type="submit" variant="accent" size="xs" data-action="confirm-fork" busy={forkBusy}>{forkBusy ? '...' : tr(lang, 'Create Fork', '创建平行分支')}</ActionButton>
          <ActionButton variant="ghost" size="xs" onClick={() => setFork(null)}>{tr(lang, 'Cancel', '取消')}</ActionButton>
        </form>
      )}

      <div ref={scrollRef} className="flex-1 min-h-0 overflow-auto bg-[var(--bg-solid)]">
        {wb.bottomTab === 'logs' && (
          !taskId ? (
            <div className="p-4 text-[11px] text-[var(--text-muted)]">{tr(lang, 'Select a task or branch to inspect its live SSE stream.', '选择任意任务或分支即可查看零轮询实时输出流。')}</div>
          ) : filteredLogs.length === 0 ? (
            <div className="p-4 text-[11px] text-[var(--text-muted)]">{logsLoading ? tr(lang, 'Loading initial output...', '正在加载已有日志...') : tr(lang, 'Waiting for live stdout/stderr frames...', '等待助手输出流帧（已开启零延迟推送）...')}</div>
          ) : (
            <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, width: '100%', position: 'relative' }}>
              {rowVirtualizer.getVirtualItems().map((vRow) => {
                const entry = filteredLogs[vRow.index];
                return (
                  <div key={entry.id} data-index={vRow.index} ref={rowVirtualizer.measureElement} style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${vRow.start}px)` }} className={`px-3 py-0.5 font-mono text-[11px] flex items-baseline gap-2.5 border-b border-[var(--border-hairline)]/40 ${entry.stream === 'stderr' ? 'bg-[var(--status-err-bg)]/40 text-[var(--status-err)]' : 'text-[var(--text-primary)]'}`}>
                    <span className="text-[10px] text-[var(--text-muted)] shrink-0 w-16 tabular-nums">{entry.at ? new Date(entry.at).toLocaleTimeString([], { hour12: false }) : '--:--:--'}</span>
                    <span className="text-[10px] uppercase shrink-0 w-11 text-[var(--text-muted)]">{entry.stream}</span>
                    <span className="whitespace-pre-wrap break-all">{entry.text}</span>
                  </div>
                );
              })}
            </div>
          )
        )}

        {wb.bottomTab === 'steps' && (
          <div className="divide-y divide-[var(--border-hairline)]" data-testid="structured-steps-list">
            {!taskId || taskSteps.length === 0 ? (
              <div className="p-4 text-[11px] text-[var(--text-muted)]">{!taskId ? tr(lang, 'Select a task to inspect structured execution spans.', '选择任务查看结构化执行步骤。') : stepsQ.isLoading ? tr(lang, 'Loading structured steps...', '正在读取执行步骤...') : tr(lang, 'No structured steps parsed yet.', '暂无结构化步骤记录。')}</div>
            ) : taskSteps.map((st) => (
              <div key={st.step_id} data-step-kind={st.kind} className="px-3 py-1.5 flex items-center justify-between gap-3 hover:bg-[var(--bg-hover)]">
                <div className="flex items-center gap-2 min-w-0">
                  <Badge tone={stepTone(st.kind, st.status)} mono className="shrink-0">{st.kind}</Badge>
                  {st.tool_name && <Badge mono className="shrink-0">{st.tool_name}</Badge>}
                  {st.file_path && <span className="font-mono text-[10px] text-[var(--sky-accent)] shrink-0">{st.file_path}</span>}
                  <span className="text-[11px] text-[var(--text-primary)] truncate">{st.summary}</span>
                </div>
                <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0">#{st.step_id} | {st.status}</span>
              </div>
            ))}
          </div>
        )}

        {wb.bottomTab === 'trace' && (
          <div className="divide-y divide-[var(--border-hairline)]">
            {traceSteps.length === 0 ? (
              <div className="p-4 text-[11px] text-[var(--text-muted)]">{tr(lang, 'No timeline steps recorded for this task.', '暂无历史轨迹记录')}</div>
            ) : traceSteps.map((step, i) => (
              <SelectableRow key={`${step.task_id}-${i}`} onSelect={() => step.task_id && onSelectTask?.(step.task_id)} className="px-3 py-1.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <Badge mono className="shrink-0">{step.actor}</Badge>
                  <span className="text-[11px] text-[var(--text-primary)] truncate">{step.label}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0 text-[10px] font-mono text-[var(--text-muted)]">
                  <span>{step.state}</span>
                  <span>{formatRelativeTime(lang, step.ts)}</span>
                  {step.forkable && step.task_id && (
                    <button type="button" data-action="fork-step" data-fork-task={step.task_id} onClick={stopAnd(() => setFork({ step, prompt: '', member: '', steering: '' }))} className="btn-press inline-flex items-center gap-1 px-1.5 py-0.5 rounded ghost-btn text-[10px] text-[var(--sky-accent)]">
                      <GitFork className="w-3 h-3" /><span>{tr(lang, 'Fork', '分叉')}</span>
                    </button>
                  )}
                </div>
              </SelectableRow>
            ))}
          </div>
        )}

        {wb.bottomTab === 'events' && (
          <div className="divide-y divide-[var(--border-hairline)]">
            {wb.recentEvents.length === 0 ? (
              <div className="p-4 text-[11px] text-[var(--text-muted)]">{tr(lang, 'Listening for SSE lifecycle events...', '正在监听系统实时事件...')}</div>
            ) : wb.recentEvents.map((ev) => (
              <SelectableRow key={ev.id} onSelect={() => ev.task_id && onSelectTask?.(ev.task_id)} className="px-3 py-1.5 flex items-center justify-between gap-3 font-mono text-[11px]">
                <div className="flex items-center gap-2 min-w-0">
                  <Badge tone="sky" mono className="shrink-0">{ev.type}</Badge>
                  {ev.task_id && <span className="text-[10px] text-[var(--text-muted)] shrink-0">{ev.task_id}</span>}
                  <span className="text-[var(--text-primary)] truncate font-sans text-[11px]">{ev.summary}</span>
                </div>
                <span className="text-[10px] text-[var(--text-muted)] shrink-0">{formatRelativeTime(lang, ev.at)}</span>
              </SelectableRow>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
