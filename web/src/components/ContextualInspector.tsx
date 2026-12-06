import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bot, Check, FileWarning, GitBranch, GitFork, RotateCcw, ShieldCheck, Square, Waypoints, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { ConfirmModal } from './ConfirmModal';
import { HandoffsList, SteeringSection, useTaskActions } from './TaskControls';
import { ActionButton, Badge, CollapsibleSection, KeyValueGrid } from './ui';
import { apiPost } from '../lib/api';
import { usePollingResource } from '../lib/hooks';
import { formatRelativeTime, formatStateLabel, type Lang, tr } from '../lib/i18n';
import type { EvidenceReceiptRow, ForkCheckpointResponse, HandoffContractRow, MemberStatus, ReviewInbox, SteerNote, TaskRow, TaskStepStats, V5TopologyPayload, WorktreeCommentRow, WorktreeDiffManifest } from '../lib/types';
import { type SelectedEntity, useWorkbenchStore } from '../stores/useWorkbenchStore';

export function ContextualInspector({ lang, selectedEntity, activeTaskId, tasks, members, topology, inbox, onRefresh, onOpenDispatch }: {
  lang: Lang;
  selectedEntity: SelectedEntity;
  activeTaskId: string | null;
  tasks: TaskRow[];
  members: MemberStatus[];
  topology: V5TopologyPayload | undefined;
  inbox?: ReviewInbox;
  onRefresh: () => void;
  onOpenDispatch: () => void;
}) {
  const qc = useQueryClient();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [showReceipts, setShowReceipts] = useState(false);
  const { logsByTask, selectEntity } = useWorkbenchStore(useShallow((s) => ({ logsByTask: s.logsByTask, selectEntity: s.selectEntity })));

  const selectedTask = tasks.find((t) => t.task_id === activeTaskId) || null;
  const activeMemberName = (selectedEntity?.kind === 'agent' ? selectedEntity.member : null) || selectedTask?.member || '';
  const memberRow = members.find((m) => m.member === activeMemberName) || null;
  const taskTopoNode = topology?.nodes.find((n) => n.kind === 'task' && n.meta?.task_id === activeTaskId);
  const wtTopoNode = topology?.nodes.find((n) => n.kind === 'worktree' && n.meta?.task_id === activeTaskId);
  const hasWt = Boolean(wtTopoNode || selectedTask?.branch_name);
  const pendingGate =
    (selectedEntity?.kind === 'gate' ? inbox?.p0.find((p) => p.id === selectedEntity.id) : null)
    || (activeTaskId ? inbox?.p0.find((p) => p.kind === 'approval' && p.task_id === activeTaskId) : null)
    || null;

  const enc = activeTaskId ? encodeURIComponent(activeTaskId) : '';
  const hasTask = Boolean(activeTaskId);
  const stepsQ = usePollingResource<{ stats: TaskStepStats }>(['v5-task-steps', activeTaskId], `/api/v5/tasks/steps?task_id=${enc}&limit=50`, { enabled: hasTask, staleTime: 15000, retry: false });
  const steerQ = usePollingResource<{ notes: SteerNote[] }>(['task-steering', activeTaskId], `/api/v4/steering?task_id=${enc}`, { enabled: hasTask, retry: false });
  const handoffQ = usePollingResource<{ handoffs: HandoffContractRow[] }>(['task-handoffs', activeTaskId], `/api/v4/handoffs?task_id=${enc}`, { enabled: hasTask, retry: false });
  const manifestQ = usePollingResource<WorktreeDiffManifest>(['v5-worktree-diff', activeTaskId], `/api/v5/worktrees/diff?task_id=${enc}`, { enabled: hasTask && hasWt, retry: false });
  const commentsQ = usePollingResource<{ comments: WorktreeCommentRow[] }>(['worktree-comments', activeTaskId], `/api/worktrees/comments?task_id=${enc}`, { enabled: hasTask && hasWt, retry: false });
  const receiptsQ = usePollingResource<{ receipts: EvidenceReceiptRow[] }>(['v5-task-evidence', activeTaskId], `/api/evidence?task_id=${enc}&limit=6`, { enabled: hasTask, staleTime: 25000, retry: false });

  const { busy, run, resolve, retry, cancel } = useTaskActions(lang, selectedTask, onRefresh, 'Workbench Inspector');

  const handleGate = (decision: 'approved' | 'rejected') => {
    if (!pendingGate) return;
    void run(() => apiPost('/api/approvals/resume', { approval_id: pendingGate.id, decision }), {
      key: `gate:${decision}`,
      success: decision === 'approved' ? tr(lang, 'Approval granted', '已批准并放行') : tr(lang, 'Approval rejected', '已拒绝该请求'),
      onSuccess: onRefresh,
    });
  };

  const handleFork = () => {
    if (!selectedTask) return;
    void run(() => apiPost<ForkCheckpointResponse>('/api/v4/trace-replay/fork', { source_task_id: selectedTask.task_id, from_step: `inspector:${selectedTask.state}` }), {
      key: 'fork',
      success: (res) => tr(lang, `Forked checkpoint branch (${res.task.task_id})`, `已拉起检查点分支 (${res.task.task_id})`),
      onSuccess: (res) => {
        qc.invalidateQueries({ queryKey: ['overview'] });
        qc.invalidateQueries({ queryKey: ['v5-topology'] });
        selectEntity({ kind: 'task', id: res.task.task_id, member: res.task.member });
        onRefresh();
      },
    });
  };

  const receipts = receiptsQ.data?.receipts || [];
  const comments = commentsQ.data?.comments || [];
  const tamperScan = manifestQ.data?.tamper_scan;
  const logCount = Math.max(Number(taskTopoNode?.meta?.log_count || 0), activeTaskId ? (logsByTask[activeTaskId] || []).length : 0);
  const stepsTotal = Number(stepsQ.data?.stats?.total ?? taskTopoNode?.meta?.steps_total ?? 0);
  const stepsDone = Number(stepsQ.data?.stats?.done ?? taskTopoNode?.meta?.steps_done ?? 0);
  const tState = String(selectedTask?.state || '').toLowerCase();
  const hitlMode = pendingGate ? 'awaiting_approval' : tState === 'needs_input' ? 'needs_input' : ['running', 'dispatching', 'dispatched', 'created'].includes(tState) ? 'running_or_queued' : ['failed', 'stalled', 'uncertain'].includes(tState) ? 'recoverable_error' : selectedTask ? 'terminal_done' : 'idle';

  return (
    <aside className="workbench-pane h-full flex flex-col overflow-hidden text-xs">
      <div className="px-3 py-2 hairline-b flex items-center justify-between gap-2 shrink-0">
        <span className="text-[12px] font-semibold text-[var(--text-primary)]">{tr(lang, 'Inspector & HITL', '上下文检验与控制')}</span>
        {selectedTask && <Badge mono>{formatStateLabel(lang, selectedTask.state)}</Badge>}
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-4">
        <div className="pb-3 border-b border-[var(--border-hairline)] space-y-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <Bot className="w-3.5 h-3.5 text-[var(--sky-accent)] shrink-0" />
              <span className="text-[13px] font-semibold text-[var(--text-primary)] truncate">{selectedTask?.title || memberRow?.name || activeMemberName || tr(lang, 'Select a task or agent', '选择左侧任务或成员')}</span>
            </div>
            <div className="mt-1 font-mono text-[10px] text-[var(--text-muted)] truncate">{activeTaskId ? `${activeTaskId} | ${activeMemberName || 'agent'}` : memberRow?.channel || 'idle'}</div>
          </div>

          {(selectedTask?.branch_name || wtTopoNode) && (
            <div className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-[var(--bg-subtle)] font-mono text-[10px] text-[var(--text-secondary)] max-w-full">
              <GitBranch className="w-3 h-3 text-[var(--sky-accent)] shrink-0" />
              <span className="truncate">{String(wtTopoNode?.meta?.branch_name || selectedTask?.branch_name)}</span>
            </div>
          )}

          {activeTaskId && (
            <KeyValueGrid items={[{ label: tr(lang, 'Steps', '真实步骤'), value: `${stepsDone}/${stepsTotal}`, testId: 'inspector-step-progress' }, { label: tr(lang, 'Logs', '日志行'), value: logCount }, { label: tr(lang, 'Notes', '批注'), value: `${comments.filter((c) => c.status !== 'resolved').length}/${comments.length}` }]} />
          )}

          {selectedTask?.error_message && <div className="p-2 rounded bg-[var(--status-err-bg)] text-[var(--status-err)] text-[11px] leading-snug">{selectedTask.error_message}</div>}

          <div className="flex flex-wrap items-center gap-1.5 pt-1" data-hitl-state={hitlMode}>
            {hitlMode === 'awaiting_approval' && pendingGate && (
              <>
                <ActionButton variant="ok" size="xs" disabled={busy} icon={<Check className="w-3 h-3" />} onClick={() => handleGate('approved')}>{tr(lang, 'Approve Gate', '批准闸门')}</ActionButton>
                <ActionButton variant="ghost" size="xs" disabled={busy} icon={<X className="w-3 h-3" />} onClick={() => handleGate('rejected')}>{tr(lang, 'Reject', '拒绝')}</ActionButton>
              </>
            )}
            {hitlMode === 'needs_input' && <ActionButton variant="accent" size="xs" disabled={busy} icon={<Check className="w-3 h-3" />} onClick={resolve}>{tr(lang, 'Mark Done', '确认完成')}</ActionButton>}
            {hitlMode === 'running_or_queued' && <ActionButton variant="ghost" size="xs" disabled={busy} icon={<Square className="w-3 h-3" />} onClick={() => setConfirmCancel(true)} className="text-[var(--status-err)]">{tr(lang, 'Stop', '终止')}</ActionButton>}
            {hitlMode === 'recoverable_error' && (
              <>
                <ActionButton variant="ghost" size="xs" disabled={busy} icon={<Check className="w-3 h-3" />} onClick={resolve}>{tr(lang, 'Ack', '签收')}</ActionButton>
                <ActionButton variant="ghost" size="xs" disabled={busy} icon={<RotateCcw className="w-3 h-3" />} onClick={() => retry()}>{tr(lang, 'Retry', '重试')}</ActionButton>
              </>
            )}
            {(hitlMode === 'recoverable_error' || hitlMode === 'terminal_done' || hitlMode === 'running_or_queued') && selectedTask && (
              <ActionButton variant="sky" size="xs" data-action="inspector-fork" disabled={busy} icon={<GitFork className="w-3 h-3" />} onClick={handleFork}>
                {hitlMode === 'terminal_done' ? tr(lang, 'Fork Counterfactual', '反事实重开分支') : tr(lang, 'Fork Checkpoint', '检查点分叉')}
              </ActionButton>
            )}
          </div>
        </div>

        <SteeringSection
          lang={lang}
          taskId={activeTaskId}
          notes={steerQ.data?.notes || []}
          onOpenDispatch={onOpenDispatch}
          onRefetch={() => {
            steerQ.refetch();
            onRefresh();
          }}
        />

        {tamperScan && (
          <section className="space-y-1.5 pb-3 border-b border-[var(--border-hairline)]">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[11px] text-[var(--text-primary)]">
                {tamperScan.tampered ? <AlertTriangle className="w-3.5 h-3.5 text-[var(--status-err)]" /> : <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />}
                <span>{tr(lang, 'Auto Test-Tamper Scan', '自动测试防篡改体检')}</span>
              </span>
              <span className="font-mono text-[10px] text-[var(--text-muted)]">{tr(lang, `${tamperScan.files_checked} test files`, `${tamperScan.files_checked} 个测试文件`)}</span>
            </div>
            {tamperScan.tampered ? (
              <div className="p-2 rounded bg-[var(--status-err-bg)] text-[var(--status-err)] text-[11px] space-y-1">
                {tamperScan.findings.slice(0, 3).map((f, idx) => <div key={idx} className="font-mono text-[10px]">{f.rule}: {f.excerpt || f.line_text || f.file || ''}</div>)}
              </div>
            ) : (
              <p className="text-[11px] text-[var(--text-muted)]">{tamperScan.files_checked > 0 ? tr(lang, 'No skipped or weakened assertions detected.', '所有改动测试文件中未检测到跳过或弱化断言行为。') : tr(lang, 'No modified test files in this worktree.', '当前分支暂未改动测试文件。')}</p>
            )}
          </section>
        )}

        <section className="space-y-1.5 pb-3 border-b border-[var(--border-hairline)]">
          <div className="flex items-center gap-1.5 font-semibold text-[11px] text-[var(--text-primary)]"><Waypoints className="w-3.5 h-3.5 text-[var(--text-muted)]" /><span>{tr(lang, 'Typed Handoff Contracts', '结构化交接契约')}</span></div>
          <HandoffsList lang={lang} handoffs={handoffQ.data?.handoffs || []} />
        </section>

        {activeTaskId && (
          <div className="-mx-3 pb-1 border-b border-[var(--border-hairline)]" data-testid="inspector-evidence-section">
            <CollapsibleSection open={showReceipts} onToggle={() => setShowReceipts((v) => !v)} icon={<ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />} title={tr(lang, 'Verified Evidence Receipts', 'SHA-256 验真存证凭据')} count={receipts.length}>
              <div className="px-3 space-y-1.5">
                {receipts.length === 0 ? (
                  <p className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'No recorded SHA-256 receipts for this task yet.', '当前任务暂未写入 SHA-256 验真存证。')}</p>
                ) : receipts.map((rc) => (
                  <div key={rc.receipt_id} className="p-2 rounded bg-[var(--bg-subtle)] space-y-0.5">
                    <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                      <span className="text-[var(--status-ok)] uppercase">{rc.kind}</span>
                      <span className="text-[var(--text-muted)]" title={rc.payload_sha256}>sha256:{String(rc.payload_sha256 || '').slice(0, 10)}</span>
                    </div>
                    <p className="text-[11px] text-[var(--text-primary)] leading-snug">{rc.summary}</p>
                  </div>
                ))}
              </div>
            </CollapsibleSection>
          </div>
        )}

        {comments.length > 0 && (
          <section className="space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-[11px] text-[var(--text-primary)]"><FileWarning className="w-3.5 h-3.5 text-[var(--status-warn)]" /><span>{tr(lang, 'Anchored Diff Notes', '关联行级代码批注')}</span></div>
            {comments.slice(0, 6).map((c) => (
              <div key={c.id} className="p-2 rounded bg-[var(--bg-subtle)] space-y-0.5">
                <div className="flex items-center justify-between font-mono text-[10px] text-[var(--text-muted)]"><span className="truncate">{c.file_path}</span><span>L{c.line_no ?? 1} | {formatStateLabel(lang, c.status)}</span></div>
                <p className="text-[11px] text-[var(--text-primary)] leading-snug">{c.body}</p>
                <div className="text-[10px] text-[var(--text-muted)]">{formatRelativeTime(lang, c.created_at)}</div>
              </div>
            ))}
          </section>
        )}
      </div>

      <ConfirmModal open={confirmCancel} title={tr(lang, 'Stop running task?', '确认停止该运行中的任务？')} description={tr(lang, `Sends cancellation signal to "${selectedTask?.title || activeTaskId}".`, `将向“${selectedTask?.title || activeTaskId}”发送优雅终止请求。`)} confirmLabel={tr(lang, 'Stop Task', '确认终止')} cancelLabel={tr(lang, 'Cancel', '取消')} danger busy={busy} onConfirm={() => cancel(() => setConfirmCancel(false))} onCancel={() => setConfirmCancel(false)} />
    </aside>
  );
}
