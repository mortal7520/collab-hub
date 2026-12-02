import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  FileWarning,
  GitBranch,
  GitFork,
  RotateCcw,
  Send,
  ShieldCheck,
  Square,
  Waypoints,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import { ConfirmModal } from './ConfirmModal';
import { apiGet, apiPost } from '../lib/api';
import { formatRelativeTime, formatStateLabel, Lang, tr } from '../lib/i18n';
import type {
  EvidenceReceiptRow,
  ForkCheckpointResponse,
  MemberStatus,
  ReviewInbox,
  TaskRow,
  TaskStepStats,
  V5TopologyPayload,
  WorktreeCommentRow,
  WorktreeDiffManifest,
} from '../lib/types';
import { SelectedEntity, useWorkbenchStore } from '../stores/useWorkbenchStore';

interface SteerNote {
  steering_id: string;
  task_id: string;
  priority: string;
  actor: string;
  instruction: string;
  status: string;
  created_at: string;
}

interface HandoffContractRow {
  contract_id: string;
  from_task_id: string;
  to_task_id: string;
  validation_status: string;
  contract_changes?: string[];
  files_touched?: string[];
}

interface ContextualInspectorProps {
  lang: Lang;
  selectedEntity: SelectedEntity;
  activeTaskId: string | null;
  tasks: TaskRow[];
  members: MemberStatus[];
  topology: V5TopologyPayload | undefined;
  inbox?: ReviewInbox;
  onRefresh: () => void;
  onOpenDispatch: () => void;
}

export function ContextualInspector({
  lang,
  selectedEntity,
  activeTaskId,
  tasks,
  members,
  topology,
  inbox,
  onRefresh,
  onOpenDispatch,
}: ContextualInspectorProps) {
  const qc = useQueryClient();
  const [steerText, setSteerText] = useState('');
  const [steerPriority, setSteerPriority] = useState<'normal' | 'high' | 'urgent'>('high');
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [showReceipts, setShowReceipts] = useState(false);

  const { logsByTask, selectEntity } = useWorkbenchStore(
    useShallow((s) => ({ logsByTask: s.logsByTask, selectEntity: s.selectEntity })),
  );

  const selectedTask = tasks.find((t) => t.task_id === activeTaskId) || null;
  const activeMemberName =
    (selectedEntity?.kind === 'agent' ? selectedEntity.member : null) ||
    selectedTask?.member ||
    '';
  const memberRow = members.find((m) => m.member === activeMemberName) || null;

  const taskTopoNode = topology?.nodes.find((n) => n.kind === 'task' && n.meta?.task_id === activeTaskId);
  const wtTopoNode = topology?.nodes.find((n) => n.kind === 'worktree' && n.meta?.task_id === activeTaskId);
  const hasWorktree = Boolean(wtTopoNode || selectedTask?.branch_name);

  const pendingGate =
    (selectedEntity?.kind === 'gate' ? inbox?.p0.find((p) => p.id === selectedEntity.id) : null) ||
    (activeTaskId ? inbox?.p0.find((p) => p.kind === 'approval' && p.task_id === activeTaskId) : null) ||
    null;

  const stepsStatsQuery = useQuery({
    queryKey: ['v5-task-steps', activeTaskId],
    queryFn: () =>
      apiGet<{ stats: TaskStepStats }>(
        `/api/v5/tasks/steps?task_id=${encodeURIComponent(activeTaskId!)}&limit=50`,
      ),
    enabled: Boolean(activeTaskId),
    staleTime: 15000,
    retry: false,
  });

  const steerQuery = useQuery({
    queryKey: ['task-steering', activeTaskId],
    queryFn: () => apiGet<{ notes: SteerNote[] }>(`/api/v4/steering?task_id=${encodeURIComponent(activeTaskId!)}`),
    enabled: Boolean(activeTaskId),
    retry: false,
  });

  const handoffQuery = useQuery({
    queryKey: ['task-handoffs', activeTaskId],
    queryFn: () =>
      apiGet<{ handoffs: HandoffContractRow[] }>(`/api/v4/handoffs?task_id=${encodeURIComponent(activeTaskId!)}`),
    enabled: Boolean(activeTaskId),
    retry: false,
  });

  const manifestQuery = useQuery({
    queryKey: ['v5-worktree-diff', activeTaskId],
    queryFn: () =>
      apiGet<WorktreeDiffManifest>(`/api/v5/worktrees/diff?task_id=${encodeURIComponent(activeTaskId!)}`),
    enabled: Boolean(activeTaskId && hasWorktree),
    retry: false,
  });

  const commentsQuery = useQuery({
    queryKey: ['worktree-comments', activeTaskId],
    queryFn: () =>
      apiGet<{ comments: WorktreeCommentRow[] }>(`/api/worktrees/comments?task_id=${encodeURIComponent(activeTaskId!)}`),
    enabled: Boolean(activeTaskId && hasWorktree),
    retry: false,
  });

  const receiptsQuery = useQuery({
    queryKey: ['v5-task-evidence', activeTaskId],
    queryFn: () =>
      apiGet<{ receipts: EvidenceReceiptRow[] }>(`/api/evidence?task_id=${encodeURIComponent(activeTaskId!)}&limit=6`),
    enabled: Boolean(activeTaskId),
    staleTime: 25000,
    retry: false,
  });
  const receipts = receiptsQuery.data?.receipts || [];

  const topoLogCount = Number(taskTopoNode?.meta?.log_count || 0);
  const liveBufCount = activeTaskId ? (logsByTask[activeTaskId] || []).length : 0;
  const logCountDisplay = Math.max(topoLogCount, liveBufCount);

  const stepsTotal = Number(stepsStatsQuery.data?.stats?.total ?? taskTopoNode?.meta?.steps_total ?? 0);
  const stepsDone = Number(stepsStatsQuery.data?.stats?.done ?? taskTopoNode?.meta?.steps_done ?? 0);

  const steerNotes = steerQuery.data?.notes || [];
  const handoffs = handoffQuery.data?.handoffs || [];
  const comments = commentsQuery.data?.comments || [];
  const tamperScan = manifestQuery.data?.tamper_scan;

  // Orthogonal 5-State HITL Machine
  const tState = String(selectedTask?.state || '').toLowerCase();
  const hitlMode = pendingGate
    ? 'awaiting_approval'
    : tState === 'needs_input'
      ? 'needs_input'
      : ['running', 'dispatching', 'dispatched', 'created'].includes(tState)
        ? 'running_or_queued'
        : ['failed', 'stalled', 'uncertain'].includes(tState)
          ? 'recoverable_error'
          : selectedTask
            ? 'terminal_done'
            : 'idle';

  const sendSteer = async (e: React.FormEvent) => {
    e.preventDefault();
    const msg = steerText.trim();
    if (!msg) return;
    if (!activeTaskId) {
      onOpenDispatch();
      return;
    }
    setBusy(true);
    try {
      await apiPost('/api/tasks/steer', {
        task_id: activeTaskId,
        priority: steerPriority,
        actor: 'operator',
        instruction: msg,
      });
      toast.success(tr(lang, 'Mid-flight steer queued', '已下发实时纠偏指令'));
      setSteerText('');
      steerQuery.refetch();
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  const ackSteer = async (steeringId: string) => {
    try {
      await apiPost('/api/v4/steering/ack', { steering_id: steeringId });
      toast.success(tr(lang, 'Marked acknowledged', '已标记签收'));
      steerQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const handleGateDecision = async (decision: 'approved' | 'rejected') => {
    if (!pendingGate) return;
    setBusy(true);
    try {
      await apiPost('/api/approvals/resume', { approval_id: pendingGate.id, decision });
      toast.success(
        decision === 'approved'
          ? tr(lang, 'Approval granted', '已批准并放行')
          : tr(lang, 'Approval rejected', '已拒绝该请求'),
      );
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  const handleResolve = async () => {
    if (!selectedTask) return;
    setBusy(true);
    try {
      await apiPost('/api/tasks/resolve', {
        task_id: selectedTask.task_id,
        resolution: selectedTask.state === 'needs_input' ? 'completed' : 'acknowledged',
        note: 'Resolved cleanly from Workbench Inspector',
      });
      toast.success(tr(lang, 'Task updated', '任务状态已更新'));
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  const handleRetry = async () => {
    if (!selectedTask) return;
    setBusy(true);
    try {
      await apiPost('/api/tasks/dispatch', {
        member: selectedTask.member,
        project_dir: selectedTask.project_dir,
        title: selectedTask.title,
        prompt: selectedTask.prompt,
        batch_id: selectedTask.batch_id || undefined,
      });
      toast.success(tr(lang, 'Re-dispatched task', '已重新派发任务'));
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  const handleForkCheckpoint = async () => {
    if (!selectedTask) return;
    setBusy(true);
    try {
      const res = await apiPost<ForkCheckpointResponse>('/api/v4/trace-replay/fork', {
        source_task_id: selectedTask.task_id,
        from_step: `inspector:${selectedTask.state}`,
      });
      toast.success(tr(lang, `Forked checkpoint branch (${res.task.task_id})`, `已拉起检查点分支 (${res.task.task_id})`));
      qc.invalidateQueries({ queryKey: ['overview'] });
      qc.invalidateQueries({ queryKey: ['v5-topology'] });
      selectEntity({ kind: 'task', id: res.task.task_id, member: res.task.member });
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  const handleCancelConfirm = async () => {
    if (!selectedTask) return;
    setBusy(true);
    try {
      await apiPost('/api/tasks/cancel', {
        task_id: selectedTask.task_id,
        reason: 'Cancelled by operator from inspector',
      });
      toast.success(tr(lang, 'Task cancelled', '已发送终止信号'));
      setConfirmCancel(false);
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="workbench-pane h-full flex flex-col overflow-hidden text-xs">
      <div className="px-3 py-2 hairline-b flex items-center justify-between gap-2 shrink-0">
        <span className="text-[12px] font-semibold text-[var(--text-primary)]">
          {tr(lang, 'Inspector & HITL', '上下文检验与控制')}
        </span>
        {selectedTask && (
          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
            {formatStateLabel(lang, selectedTask.state)}
          </span>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-4">
        <div className="pb-3 border-b border-[var(--border-hairline)] space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <Bot className="w-3.5 h-3.5 text-[var(--sky-accent)] shrink-0" />
                <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">
                  {selectedTask?.title || memberRow?.name || activeMemberName || tr(lang, 'Select a task or agent', '选择左侧任务或成员')}
                </span>
              </div>
              <div className="mt-1 font-mono text-[10px] text-[var(--text-muted)] truncate">
                {activeTaskId ? `${activeTaskId} | ${activeMemberName || 'agent'}` : memberRow?.channel || 'idle'}
              </div>
            </div>
          </div>

          {(selectedTask?.branch_name || wtTopoNode) && (
            <div className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-[var(--bg-subtle)] font-mono text-[10px] text-[var(--text-secondary)] max-w-full">
              <GitBranch className="w-3 h-3 text-[var(--sky-accent)] shrink-0" />
              <span className="truncate">{String(wtTopoNode?.meta?.branch_name || selectedTask?.branch_name)}</span>
            </div>
          )}

          {activeTaskId && (
            <div className="grid grid-cols-3 gap-1.5 pt-1 font-mono text-[10px]">
              <div className="p-1.5 rounded bg-[var(--bg-subtle)]">
                <div className="text-[var(--text-muted)]">{tr(lang, 'Steps', '真实步骤')}</div>
                <div className="text-[12px] font-semibold text-[var(--text-primary)] tabular-nums" data-testid="inspector-step-progress">
                  {stepsDone}/{stepsTotal}
                </div>
              </div>
              <div className="p-1.5 rounded bg-[var(--bg-subtle)]">
                <div className="text-[var(--text-muted)]">{tr(lang, 'Logs', '日志行')}</div>
                <div className="text-[12px] font-semibold text-[var(--text-primary)] tabular-nums">{logCountDisplay}</div>
              </div>
              <div className="p-1.5 rounded bg-[var(--bg-subtle)]">
                <div className="text-[var(--text-muted)]">{tr(lang, 'Notes', '批注')}</div>
                <div className="text-[12px] font-semibold text-[var(--text-primary)] tabular-nums">
                  {comments.filter((c) => c.status !== 'resolved').length}/{comments.length}
                </div>
              </div>
            </div>
          )}

          {selectedTask?.error_message && (
            <div className="p-2 rounded bg-[var(--status-err-bg)] text-[var(--status-err)] text-[11px] leading-snug">
              {selectedTask.error_message}
            </div>
          )}

          {/* 5-State Orthogonal HITL Action Machine */}
          <div className="flex flex-wrap items-center gap-1.5 pt-1" data-hitl-state={hitlMode}>
            {hitlMode === 'awaiting_approval' && pendingGate && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleGateDecision('approved')}
                  className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded bg-[var(--status-ok-bg)] text-[var(--status-ok)] text-[11px] font-medium"
                >
                  <Check className="w-3 h-3" />
                  {tr(lang, 'Approve Gate', '批准闸门')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleGateDecision('rejected')}
                  className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded ghost-btn text-[11px]"
                >
                  <X className="w-3 h-3" />
                  {tr(lang, 'Reject', '拒绝')}
                </button>
              </>
            )}

            {hitlMode === 'needs_input' && (
              <button
                type="button"
                disabled={busy}
                onClick={handleResolve}
                className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded accent-btn text-[11px] font-medium"
              >
                <Check className="w-3 h-3" />
                {tr(lang, 'Mark Done', '确认完成')}
              </button>
            )}

            {hitlMode === 'running_or_queued' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmCancel(true)}
                className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded ghost-btn text-[11px] text-[var(--status-err)]"
              >
                <Square className="w-3 h-3" />
                {tr(lang, 'Stop', '终止')}
              </button>
            )}

            {hitlMode === 'recoverable_error' && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleResolve}
                  className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded ghost-btn text-[11px]"
                >
                  <Check className="w-3 h-3" />
                  {tr(lang, 'Ack', '签收')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleRetry}
                  className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded ghost-btn text-[11px]"
                >
                  <RotateCcw className="w-3 h-3" />
                  {tr(lang, 'Retry', '重试')}
                </button>
              </>
            )}

            {(hitlMode === 'recoverable_error' || hitlMode === 'terminal_done' || hitlMode === 'running_or_queued') && selectedTask && (
              <button
                type="button"
                data-action="inspector-fork"
                disabled={busy}
                onClick={handleForkCheckpoint}
                className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded sky-btn text-[11px] font-medium"
              >
                <GitFork className="w-3 h-3" />
                {hitlMode === 'terminal_done'
                  ? tr(lang, 'Fork Counterfactual', '反事实重开分支')
                  : tr(lang, 'Fork Checkpoint', '检查点分叉')}
              </button>
            )}
          </div>
        </div>

        {/* Mid-Flight Steering */}
        <section className="space-y-2 pb-3 border-b border-[var(--border-hairline)]">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[11px] text-[var(--text-primary)]">
              {tr(lang, 'Mid-Flight Steering', '实时加塞纠偏')}
            </span>
            <select
              aria-label={tr(lang, 'Steer priority', '纠偏优先级')}
              value={steerPriority}
              onChange={(e) => setSteerPriority(e.target.value as 'normal' | 'high' | 'urgent')}
              className="px-1.5 py-0.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[10px]"
            >
              <option value="normal">{tr(lang, 'Normal', '常规')}</option>
              <option value="high">{tr(lang, 'High', '优先')}</option>
              <option value="urgent">{tr(lang, 'Urgent', '紧急')}</option>
            </select>
          </div>
          <form onSubmit={sendSteer} className="space-y-1.5">
            <textarea
              rows={2}
              value={steerText}
              onChange={(e) => setSteerText(e.target.value)}
              placeholder={
                activeTaskId
                  ? tr(lang, 'Append guidance to active run...', '输入中途纠偏要求，不中断执行即刻排队生效...')
                  : tr(lang, 'Select a task first or describe a new task...', '先选中运行中任务即可追加指令...')
              }
              className="w-full px-2.5 py-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-canvas)] text-[12px] text-[var(--text-primary)] outline-none resize-none"
            />
            <button
              type="submit"
              disabled={busy || (Boolean(activeTaskId) && !steerText.trim())}
              className="btn-press w-full py-1.5 rounded-md accent-btn text-[11px] font-medium inline-flex items-center justify-center gap-1.5 disabled:opacity-45"
            >
              <Send className="w-3 h-3" />
              {activeTaskId ? tr(lang, 'Queue Steering Note', '发送纠偏指令') : tr(lang, 'Dispatch New Task', '去派发新任务')}
            </button>
          </form>

          {steerNotes.length > 0 && (
            <div className="space-y-1.5 pt-1">
              {steerNotes.slice(0, 5).map((n) => (
                <div key={n.steering_id} className="p-2 rounded bg-[var(--bg-subtle)] space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[10px] font-mono">
                    <span className="text-[var(--text-muted)]">
                      [{n.priority === 'urgent' ? tr(lang, 'Urgent', '紧急') : n.priority === 'high' ? tr(lang, 'High', '优先') : tr(lang, 'Normal', '常规')}] {formatStateLabel(lang, n.status)}
                    </span>
                    {n.status === 'pending' && (
                      <button
                        type="button"
                        onClick={() => ackSteer(n.steering_id)}
                        className="text-[var(--sky-accent)] hover:underline"
                      >
                        {tr(lang, 'Ack', '签收')}
                      </button>
                    )}
                  </div>
                  <p className="text-[11px] text-[var(--text-primary)] leading-snug">{n.instruction}</p>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Automatic Test Tampering Audit */}
        {tamperScan && (
          <section className="space-y-1.5 pb-3 border-b border-[var(--border-hairline)]">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[11px] text-[var(--text-primary)]">
                {tamperScan.tampered ? (
                  <AlertTriangle className="w-3.5 h-3.5 text-[var(--status-err)]" />
                ) : (
                  <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                )}
                <span>{tr(lang, 'Auto Test-Tamper Scan', '自动测试防篡改体检')}</span>
              </span>
              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                {tr(lang, `${tamperScan.files_checked} test files`, `${tamperScan.files_checked} 个测试文件`)}
              </span>
            </div>
            {tamperScan.tampered ? (
              <div className="p-2 rounded bg-[var(--status-err-bg)] text-[var(--status-err)] text-[11px] space-y-1">
                {tamperScan.findings.slice(0, 3).map((f, idx) => (
                  <div key={idx} className="font-mono text-[10px]">
                    {f.rule}: {f.excerpt || f.line_text || f.file || ''}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-[var(--text-muted)]">
                {tamperScan.files_checked > 0
                  ? tr(lang, 'No skipped or weakened assertions detected.', '所有改动测试文件中未检测到跳过或弱化断言行为。')
                  : tr(lang, 'No modified test files in this worktree.', '当前分支暂未改动测试文件。')}
              </p>
            )}
          </section>
        )}

        {/* Typed Handoff Contracts */}
        <section className="space-y-1.5 pb-3 border-b border-[var(--border-hairline)]">
          <div className="flex items-center gap-1.5 font-semibold text-[11px] text-[var(--text-primary)]">
            <Waypoints className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <span>{tr(lang, 'Typed Handoff Contracts', '结构化交接契约')}</span>
          </div>
          {handoffs.length === 0 ? (
            <p className="text-[11px] text-[var(--text-muted)]">
              {tr(lang, 'No handoff contracts attached to this task.', '当前任务暂无关联交接契约。')}
            </p>
          ) : (
            handoffs.map((h) => (
              <div key={h.contract_id} className="p-2 rounded bg-[var(--bg-subtle)] space-y-1">
                <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                  <span className="truncate text-[var(--text-primary)]">
                    {h.from_task_id} {'->'} {h.to_task_id}
                  </span>
                  <span
                    className={
                      h.validation_status === 'valid' ? 'text-[var(--status-ok)]' : 'text-[var(--status-warn)]'
                    }
                  >
                    {formatStateLabel(lang, h.validation_status)}
                  </span>
                </div>
                {(h.contract_changes || []).slice(0, 2).map((chg, idx) => (
                  <p key={idx} className="text-[11px] text-[var(--text-secondary)] leading-snug">
                    {chg}
                  </p>
                ))}
              </div>
            ))
          )}
        </section>

        {/* Verified SHA-256 Evidence Receipts (Collapsible) */}
        {activeTaskId && (
          <section className="space-y-1.5 pb-3 border-b border-[var(--border-hairline)]" data-testid="inspector-evidence-section">
            <button
              type="button"
              onClick={() => setShowReceipts((v) => !v)}
              className="w-full flex items-center justify-between gap-2 text-left font-semibold text-[11px] text-[var(--text-primary)]"
            >
              <span className="inline-flex items-center gap-1.5">
                {showReceipts ? <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)]" /> : <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)]" />}
                <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                <span>{tr(lang, 'Verified Evidence Receipts', 'SHA-256 验真存证凭据')}</span>
              </span>
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                {receipts.length}
              </span>
            </button>
            {showReceipts && (
              receipts.length === 0 ? (
                <p className="text-[11px] text-[var(--text-muted)]">
                  {tr(lang, 'No recorded SHA-256 receipts for this task yet.', '当前任务暂未写入 SHA-256 验真存证。')}
                </p>
              ) : (
                <div className="space-y-1.5">
                  {receipts.map((rc) => (
                    <div key={rc.receipt_id} className="p-2 rounded bg-[var(--bg-subtle)] space-y-0.5">
                      <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                        <span className="text-[var(--status-ok)] uppercase">{rc.kind}</span>
                        <span className="text-[var(--text-muted)]" title={rc.payload_sha256}>
                          sha256:{String(rc.payload_sha256 || '').slice(0, 10)}
                        </span>
                      </div>
                      <p className="text-[11px] text-[var(--text-primary)] leading-snug">{rc.summary}</p>
                    </div>
                  ))}
                </div>
              )
            )}
          </section>
        )}

        {comments.length > 0 && (
          <section className="space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-[11px] text-[var(--text-primary)]">
              <FileWarning className="w-3.5 h-3.5 text-[var(--status-warn)]" />
              <span>{tr(lang, 'Anchored Diff Notes', '关联行级代码批注')}</span>
            </div>
            {comments.slice(0, 6).map((c) => (
              <div key={c.id} className="p-2 rounded bg-[var(--bg-subtle)] space-y-0.5">
                <div className="flex items-center justify-between font-mono text-[10px] text-[var(--text-muted)]">
                  <span className="truncate">{c.file_path}</span>
                  <span>
                    L{c.line_no ?? 1} | {formatStateLabel(lang, c.status)}
                  </span>
                </div>
                <p className="text-[11px] text-[var(--text-primary)] leading-snug">{c.body}</p>
                <div className="text-[10px] text-[var(--text-muted)]">{formatRelativeTime(lang, c.created_at)}</div>
              </div>
            ))}
          </section>
        )}
      </div>

      <ConfirmModal
        open={confirmCancel}
        title={tr(lang, 'Stop running task?', '确认停止该运行中的任务？')}
        description={tr(
          lang,
          `Sends cancellation signal to "${selectedTask?.title || activeTaskId}".`,
          `将向“${selectedTask?.title || activeTaskId}”发送优雅终止请求。`,
        )}
        confirmLabel={tr(lang, 'Stop Task', '确认终止')}
        cancelLabel={tr(lang, 'Cancel', '取消')}
        danger={true}
        busy={busy}
        onConfirm={handleCancelConfirm}
        onCancel={() => setConfirmCancel(false)}
      />
    </aside>
  );
}
