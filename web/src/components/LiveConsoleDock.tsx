import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Activity,
  ArrowDownToLine,
  ChevronDown,
  GitFork,
  Layers,
  ListTree,
  Search,
  Terminal,
} from 'lucide-react';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import { apiGet, apiPost } from '../lib/api';
import { formatRelativeTime, Lang, tr } from '../lib/i18n';
import type { ForkCheckpointResponse, LiveLogEntry, TaskStepRow, TaskStepStats } from '../lib/types';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';

interface TraceStep {
  ts: string;
  kind: string;
  task_id: string;
  actor: string;
  label: string;
  state: string;
  forkable: boolean;
}

interface LiveConsoleDockProps {
  lang: Lang;
  taskId: string | null;
  onSelectTask?: (taskId: string) => void;
  onForked?: (res: ForkCheckpointResponse) => void;
  onCollapse?: () => void;
}

function stepBadgeClass(kind: string, status: string): string {
  if (status === 'error' || kind === 'error') return 'bg-[var(--status-err-bg)] text-[var(--status-err)]';
  if (kind === 'test_run') return 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]';
  if (kind === 'file_edit') return 'bg-[var(--status-info-bg)] text-[var(--status-info)]';
  if (kind === 'tool_call') return 'bg-[var(--status-warn-bg)] text-[var(--status-warn)]';
  return 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]';
}

export function LiveConsoleDock({ lang, taskId, onSelectTask, onForked, onCollapse }: LiveConsoleDockProps) {
  const qc = useQueryClient();
  const scrollParentRef = useRef<HTMLDivElement | null>(null);
  const [followTail, setFollowTail] = useState(true);
  const [forkDraftStep, setForkDraftStep] = useState<TraceStep | null>(null);
  const [forkPrompt, setForkPrompt] = useState('');
  const [forkMember, setForkMember] = useState('');
  const [forkSteering, setForkSteering] = useState('');
  const [forkBusy, setForkBusy] = useState(false);

  const {
    bottomTab,
    setBottomTab,
    logStreamFilter,
    setLogStreamFilter,
    logSearch,
    setLogSearch,
    logsByTask,
    seedTaskLogs,
    recentEvents,
  } = useWorkbenchStore(
    useShallow((s) => ({
      bottomTab: s.bottomTab,
      setBottomTab: s.setBottomTab,
      logStreamFilter: s.logStreamFilter,
      setLogStreamFilter: s.setLogStreamFilter,
      logSearch: s.logSearch,
      setLogSearch: s.setLogSearch,
      logsByTask: s.logsByTask,
      seedTaskLogs: s.seedTaskLogs,
      recentEvents: s.recentEvents,
    })),
  );

  const seedLogsQuery = useQuery({
    queryKey: ['v5-task-logs-seed', taskId],
    queryFn: () =>
      apiGet<{ logs?: Array<{ id?: number; ts?: string; created_at?: string; stream?: string; text?: string }> }>(
        `/api/tasks/logs?task_id=${encodeURIComponent(taskId!)}&limit=200`,
      ),
    enabled: Boolean(taskId),
    staleTime: Infinity,
    retry: false,
  });

  useEffect(() => {
    if (!taskId || !seedLogsQuery.data?.logs) return;
    const mapped: LiveLogEntry[] = seedLogsQuery.data.logs.map((row, idx) => ({
      id: row.id != null ? `log:${row.id}` : `seed:${taskId}:${idx}:${String(row.text || '').slice(0, 32)}`,
      log_id: row.id,
      task_id: taskId,
      stream: String(row.stream || 'stdout'),
      text: String(row.text || ''),
      at: String(row.ts || row.created_at || ''),
    }));
    seedTaskLogs(taskId, mapped);
  }, [taskId, seedLogsQuery.data, seedTaskLogs]);

  const stepsQuery = useQuery({
    queryKey: ['v5-task-steps', taskId],
    queryFn: () =>
      apiGet<{ task_id: string; steps: TaskStepRow[]; stats: TaskStepStats }>(
        `/api/v5/tasks/steps?task_id=${encodeURIComponent(taskId!)}&limit=200`,
      ),
    enabled: Boolean(taskId && bottomTab === 'steps'),
    staleTime: 10000,
    retry: false,
  });

  const traceQuery = useQuery({
    queryKey: ['v5-trace-replay', taskId],
    queryFn: () =>
      apiGet<{ batch_id?: string; steps_count: number; steps: TraceStep[] }>(
        taskId ? `/api/v4/trace-replay?task_id=${encodeURIComponent(taskId)}` : '/api/v4/trace-replay',
      ),
    enabled: bottomTab === 'trace',
    staleTime: 15000,
    retry: false,
  });

  const rawLogs = useMemo(() => (taskId ? logsByTask[taskId] || [] : []), [logsByTask, taskId]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return rawLogs.filter((entry) => {
      if (logStreamFilter !== 'all' && entry.stream !== logStreamFilter) return false;
      if (q && !entry.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [rawLogs, logStreamFilter, logSearch]);

  const rowVirtualizer = useVirtualizer({
    count: bottomTab === 'logs' ? filteredLogs.length : 0,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => 22,
    overscan: 14,
  });

  useEffect(() => {
    if (bottomTab === 'logs' && followTail && filteredLogs.length > 0) {
      rowVirtualizer.scrollToIndex(filteredLogs.length - 1, { align: 'end' });
    }
  }, [bottomTab, followTail, filteredLogs.length, rowVirtualizer]);

  const submitFork = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!forkDraftStep?.task_id) return;
    setForkBusy(true);
    try {
      const res = await apiPost<ForkCheckpointResponse>('/api/v4/trace-replay/fork', {
        source_task_id: forkDraftStep.task_id,
        from_step: `${forkDraftStep.kind}:${forkDraftStep.actor}`,
        override_member: forkMember.trim() || undefined,
        override_prompt: forkPrompt.trim() || undefined,
        inject_steering: forkSteering.trim() || undefined,
      });
      toast.success(
        res.checkpoint_sha
          ? tr(lang, `Forked at checkpoint ${res.checkpoint_sha.slice(0, 7)}`, `已基于检查点 ${res.checkpoint_sha.slice(0, 7)} 拉起平行工作树`)
          : tr(lang, 'Forked checkpoint task created', '已拉起因果检查点分支任务'),
      );
      setForkDraftStep(null);
      setForkPrompt('');
      setForkMember('');
      setForkSteering('');
      qc.invalidateQueries({ queryKey: ['overview'] });
      qc.invalidateQueries({ queryKey: ['v5-topology'] });
      qc.invalidateQueries({ queryKey: ['v5-trace-replay'] });
      onForked?.(res);
      if (res?.task?.task_id) onSelectTask?.(res.task.task_id);
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setForkBusy(false);
    }
  };

  const traceSteps = traceQuery.data?.steps || [];
  const taskSteps = stepsQuery.data?.steps || [];

  return (
    <section
      className="workbench-pane h-full flex flex-col overflow-hidden text-xs"
      data-testid="live-console-dock"
    >
      <div className="px-3 py-1.5 hairline-b flex flex-wrap items-center justify-between gap-2 shrink-0 bg-[var(--bg-solid)]">
        <div className="flex items-center gap-1" role="tablist" aria-label={tr(lang, 'Console views', '控制台视图')}>
          <button
            type="button"
            role="tab"
            aria-selected={bottomTab === 'logs'}
            data-console-tab="logs"
            onClick={() => setBottomTab('logs')}
            className={`btn-press inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium ${
              bottomTab === 'logs' ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Terminal className="w-3 h-3" />
            <span>{tr(lang, 'Live Logs', '实时输出流')}</span>
            <span className="font-mono text-[10px] px-1 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)]" data-testid="console-log-count">
              {rawLogs.length}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={bottomTab === 'steps'}
            data-console-tab="steps"
            onClick={() => setBottomTab('steps')}
            className={`btn-press inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium ${
              bottomTab === 'steps' ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Layers className="w-3 h-3" />
            <span>{tr(lang, 'Steps', '执行步骤')}</span>
            {stepsQuery.data?.stats && (
              <span className="font-mono text-[10px] px-1 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                {stepsQuery.data.stats.total}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={bottomTab === 'trace'}
            data-console-tab="trace"
            onClick={() => setBottomTab('trace')}
            className={`btn-press inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium ${
              bottomTab === 'trace' ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <ListTree className="w-3 h-3" />
            <span>{tr(lang, 'Trace & Fork', '因果回溯')}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={bottomTab === 'events'}
            data-console-tab="events"
            onClick={() => setBottomTab('events')}
            className={`btn-press inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium ${
              bottomTab === 'events' ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Activity className="w-3 h-3" />
            <span>{tr(lang, 'Events', '事件流')}</span>
            <span className="font-mono text-[10px] px-1 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)]">
              {recentEvents.length}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {bottomTab === 'logs' && (
            <>
              <div className="inline-flex items-center p-0.5 rounded subtle-band border border-[var(--border-hairline)] text-[10px]">
                {(['all', 'stdout', 'stderr'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setLogStreamFilter(mode)}
                    className={`px-1.5 py-0.5 rounded ${
                      logStreamFilter === mode ? 'bg-[var(--bg-solid)] text-[var(--text-primary)] font-medium' : 'text-[var(--text-muted)]'
                    }`}
                  >
                    {mode}
                  </button>
                ))}
              </div>
              <label className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
                <Search className="w-3 h-3 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={logSearch}
                  onChange={(e) => setLogSearch(e.target.value)}
                  placeholder={tr(lang, 'Filter logs...', '过滤日志...')}
                  className="bg-transparent outline-none text-[11px] w-28 sm:w-36 text-[var(--text-primary)]"
                />
              </label>
              <button
                type="button"
                onClick={() => setFollowTail((v) => !v)}
                title={tr(lang, 'Auto-follow tail', '自动滚动到最新行')}
                className={`btn-press inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] ${
                  followTail ? 'bg-[var(--bg-active)] text-[var(--sky-accent)]' : 'ghost-btn'
                }`}
              >
                <ArrowDownToLine className="w-3 h-3" />
                <span>{tr(lang, 'Follow', '跟随')}</span>
              </button>
            </>
          )}
          {onCollapse && (
            <button
              type="button"
              onClick={onCollapse}
              title={tr(lang, 'Collapse console (Ctrl+J)', '收起控制台 (Ctrl+J)')}
              aria-label={tr(lang, 'Collapse console', '收起控制台')}
              className="btn-press p-1 rounded ghost-btn"
            >
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Inline Causal Fork Form */}
      {bottomTab === 'trace' && forkDraftStep && (
        <form
          onSubmit={submitFork}
          className="px-3 py-2 hairline-b bg-[var(--bg-subtle)] flex flex-wrap items-center gap-2 shrink-0"
          data-testid="fork-composer"
        >
          <span className="font-mono text-[11px] font-semibold text-[var(--sky-accent)]">
            Fork {forkDraftStep.task_id}
          </span>
          <input
            type="text"
            value={forkMember}
            onChange={(e) => setForkMember(e.target.value)}
            placeholder={tr(lang, 'Agent (optional)', '指定成员(可留空)')}
            className="w-28 px-2 py-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-solid)] text-[11px]"
          />
          <input
            type="text"
            data-input="fork-prompt"
            value={forkPrompt}
            onChange={(e) => setForkPrompt(e.target.value)}
            placeholder={tr(lang, 'Override prompt (optional)...', '覆盖分支提示词(可留空)...')}
            className="flex-1 min-w-[160px] px-2 py-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-solid)] text-[11px]"
          />
          <input
            type="text"
            data-input="fork-steering"
            value={forkSteering}
            onChange={(e) => setForkSteering(e.target.value)}
            placeholder={tr(lang, 'Initial steering note...', '初始纠偏说明(可选)...')}
            className="w-44 px-2 py-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-solid)] text-[11px]"
          />
          <button
            type="submit"
            data-action="confirm-fork"
            disabled={forkBusy}
            className="btn-press px-2.5 py-1 rounded accent-btn text-[11px] font-medium"
          >
            {forkBusy ? '...' : tr(lang, 'Create Fork', '创建平行分支')}
          </button>
          <button
            type="button"
            onClick={() => setForkDraftStep(null)}
            className="px-2 py-1 rounded ghost-btn text-[11px]"
          >
            {tr(lang, 'Cancel', '取消')}
          </button>
        </form>
      )}

      <div ref={scrollParentRef} className="flex-1 min-h-0 overflow-auto bg-[var(--bg-solid)]">
        {bottomTab === 'logs' && (
          !taskId ? (
            <div className="p-4 text-[11px] text-[var(--text-muted)]">
              {tr(lang, 'Select a task or branch to inspect its live SSE stream.', '选择任意任务或分支即可查看零轮询实时输出流。')}
            </div>
          ) : filteredLogs.length === 0 ? (
            <div className="p-4 text-[11px] text-[var(--text-muted)]">
              {seedLogsQuery.isLoading
                ? tr(lang, 'Loading initial output...', '正在加载已有日志...')
                : tr(lang, 'Waiting for live stdout/stderr frames...', '等待助手输出流帧（已开启零延迟推送）...')}
            </div>
          ) : (
            <div
              style={{
                height: `${rowVirtualizer.getTotalSize()}px`,
                width: '100%',
                position: 'relative',
              }}
            >
              {rowVirtualizer.getVirtualItems().map((vRow) => {
                const entry = filteredLogs[vRow.index];
                const isErr = entry.stream === 'stderr';
                return (
                  <div
                    key={entry.id}
                    data-index={vRow.index}
                    ref={rowVirtualizer.measureElement}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${vRow.start}px)`,
                    }}
                    className={`px-3 py-0.5 font-mono text-[11px] flex items-baseline gap-2.5 border-b border-[var(--border-hairline)]/40 ${
                      isErr ? 'bg-[var(--status-err-bg)]/40 text-[var(--status-err)]' : 'text-[var(--text-primary)]'
                    }`}
                  >
                    <span className="text-[10px] text-[var(--text-muted)] shrink-0 w-16 tabular-nums">
                      {entry.at ? new Date(entry.at).toLocaleTimeString([], { hour12: false }) : '--:--:--'}
                    </span>
                    <span className="text-[10px] uppercase shrink-0 w-11 text-[var(--text-muted)]">
                      {entry.stream}
                    </span>
                    <span className="whitespace-pre-wrap break-all">{entry.text}</span>
                  </div>
                );
              })}
            </div>
          )
        )}

        {bottomTab === 'steps' && (
          <div className="divide-y divide-[var(--border-hairline)]" data-testid="structured-steps-list">
            {!taskId ? (
              <div className="p-4 text-[11px] text-[var(--text-muted)]">
                {tr(lang, 'Select a task to inspect structured execution spans.', '选择任务查看结构化执行步骤。')}
              </div>
            ) : taskSteps.length === 0 ? (
              <div className="p-4 text-[11px] text-[var(--text-muted)]">
                {stepsQuery.isLoading
                  ? tr(lang, 'Loading structured steps...', '正在读取执行步骤...')
                  : tr(lang, 'No structured steps parsed yet.', '暂无结构化步骤记录。')}
              </div>
            ) : (
              taskSteps.map((st) => (
                <div
                  key={st.step_id}
                  data-step-kind={st.kind}
                  className="px-3 py-1.5 flex items-center justify-between gap-3 hover:bg-[var(--bg-hover)]"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded shrink-0 ${stepBadgeClass(st.kind, st.status)}`}>
                      {st.kind}
                    </span>
                    {st.tool_name && (
                      <span className="font-mono text-[10px] px-1 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)] shrink-0">
                        {st.tool_name}
                      </span>
                    )}
                    {st.file_path && (
                      <span className="font-mono text-[10px] text-[var(--sky-accent)] shrink-0">
                        {st.file_path}
                      </span>
                    )}
                    <span className="text-[11px] text-[var(--text-primary)] truncate">{st.summary}</span>
                  </div>
                  <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0">
                    #{st.step_id} | {st.status}
                  </span>
                </div>
              ))
            )}
          </div>
        )}

        {bottomTab === 'trace' && (
          <div className="divide-y divide-[var(--border-hairline)]">
            {traceSteps.length === 0 ? (
              <div className="p-4 text-[11px] text-[var(--text-muted)]">
                {tr(lang, 'No timeline steps recorded for this task.', '暂无历史轨迹记录')}
              </div>
            ) : (
              traceSteps.map((step, i) => (
                <div
                  key={`${step.task_id}-${i}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => step.task_id && onSelectTask?.(step.task_id)}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && step.task_id) {
                      e.preventDefault();
                      onSelectTask?.(step.task_id);
                    }
                  }}
                  className="px-3 py-1.5 flex items-center justify-between gap-3 hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-secondary)] shrink-0">
                      {step.actor}
                    </span>
                    <span className="text-[11px] text-[var(--text-primary)] truncate">{step.label}</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 text-[10px] font-mono text-[var(--text-muted)]">
                    <span>{step.state}</span>
                    <span>{formatRelativeTime(lang, step.ts)}</span>
                    {step.forkable && step.task_id && (
                      <button
                        type="button"
                        data-action="fork-step"
                        data-fork-task={step.task_id}
                        onClick={(e) => {
                          e.stopPropagation();
                          setForkDraftStep(step);
                        }}
                        className="btn-press inline-flex items-center gap-1 px-1.5 py-0.5 rounded ghost-btn text-[10px] text-[var(--sky-accent)]"
                      >
                        <GitFork className="w-3 h-3" />
                        <span>{tr(lang, 'Fork', '分叉')}</span>
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {bottomTab === 'events' && (
          <div className="divide-y divide-[var(--border-hairline)]">
            {recentEvents.length === 0 ? (
              <div className="p-4 text-[11px] text-[var(--text-muted)]">
                {tr(lang, 'Listening for SSE lifecycle events...', '正在监听系统实时事件...')}
              </div>
            ) : (
              recentEvents.map((ev) => (
                <div
                  key={ev.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => ev.task_id && onSelectTask?.(ev.task_id)}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && ev.task_id) {
                      e.preventDefault();
                      onSelectTask?.(ev.task_id);
                    }
                  }}
                  className="px-3 py-1.5 flex items-center justify-between gap-3 hover:bg-[var(--bg-hover)] cursor-pointer font-mono text-[11px]"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--sky-accent)] text-[10px] shrink-0">
                      {ev.type}
                    </span>
                    {ev.task_id && (
                      <span className="text-[10px] text-[var(--text-muted)] shrink-0">{ev.task_id}</span>
                    )}
                    <span className="text-[var(--text-primary)] truncate font-sans text-[11px]">{ev.summary}</span>
                  </div>
                  <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                    {formatRelativeTime(lang, ev.at)}
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
}
