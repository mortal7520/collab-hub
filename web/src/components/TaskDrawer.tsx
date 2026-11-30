import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Check,
  FileWarning,
  GitCommitHorizontal,
  Navigation,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal } from './ConfirmModal';
import { DetailDrawer } from './DetailDrawer';
import { apiGet, apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';
import type { TaskRow } from '../lib/types';

interface TaskDrawerProps {
  taskId: string | null;
  tasks: TaskRow[];
  lang: Lang;
  onClose: () => void;
  onRefresh: () => void;
}

type SteerNote = {
  steering_id: string;
  priority: string;
  actor: string;
  instruction: string;
  status: string;
  created_at: string;
};

type HandoffContractRow = {
  contract_id: string;
  from_task_id: string;
  to_task_id?: string | null;
  files_touched: string[];
  contract_changes: string[];
  validation_status: string;
  validation_errors?: string[];
};

type TraceStep = {
  ts: string;
  kind: string;
  task_id: string;
  actor: string;
  label: string;
  state: string;
};

export function TaskDrawer({ taskId, tasks, lang, onClose, onRefresh }: TaskDrawerProps) {
  const [steerPriority, setSteerPriority] = useState<'urgent' | 'high' | 'normal'>('high');
  const [steerText, setSteerText] = useState('');
  const [diffText, setDiffText] = useState('');
  const [tamperReport, setTamperReport] = useState<{
    tampered: boolean;
    severity: string;
    findings_count: number;
    findings: Array<{ rule: string; severity: string; file: string; line: number; snippet: string }>;
  } | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [busy, setBusy] = useState(false);

  const task = tasks.find((t) => t.task_id === taskId) || null;
  const open = Boolean(taskId);

  const logsQuery = useQuery({
    queryKey: ['task-logs', taskId],
    queryFn: () =>
      apiGet<{ logs?: Array<{ id: number; ts?: string; stream: string; text: string }> }>(
        `/api/tasks/logs?task_id=${encodeURIComponent(taskId!)}`,
      ),
    enabled: open,
  });

  const steerQuery = useQuery({
    queryKey: ['task-steering', taskId],
    queryFn: () => apiGet<{ notes: SteerNote[] }>(`/api/v4/steering?task_id=${encodeURIComponent(taskId!)}`),
    enabled: open,
  });

  const handoffQuery = useQuery({
    queryKey: ['task-handoffs', taskId],
    queryFn: () =>
      apiGet<{ handoffs: HandoffContractRow[] }>(`/api/v4/handoffs?task_id=${encodeURIComponent(taskId!)}`),
    enabled: open,
  });

  const traceQuery = useQuery({
    queryKey: ['task-trace', taskId],
    queryFn: () =>
      apiGet<{ batch_id?: string; steps_count: number; steps: TraceStep[] }>(
        `/api/v4/trace-replay?task_id=${encodeURIComponent(taskId!)}`,
      ),
    enabled: open,
  });

  const sendSteer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!taskId || !steerText.trim()) return;
    setBusy(true);
    try {
      await apiPost('/api/tasks/steer', {
        task_id: taskId,
        priority: steerPriority,
        instruction: steerText.trim(),
      });
      toast.success(tr(lang, 'Mid-flight steering note queued', '中途纠偏指令已写入队列'));
      setSteerText('');
      steerQuery.refetch();
      traceQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  const ackSteer = async (steeringId: string) => {
    try {
      await apiPost('/api/v4/steering/ack', { steering_id: steeringId });
      toast.success(tr(lang, 'Steering note acknowledged', '已标记纠偏送达'));
      steerQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const runTamperScan = async () => {
    const sample =
      diffText.trim() ||
      '--- a/src/handler.mjs\n+++ b/src/handler.mjs\n+ return { ok: true };';
    try {
      const res = await apiPost<{
        tampered: boolean;
        severity: string;
        findings_count: number;
        findings: Array<{ rule: string; severity: string; file: string; line: number; snippet: string }>;
      }>('/api/v4/diff/tamper-check', { diff_text: sample });
      setTamperReport(res);
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const handleResolve = async () => {
    if (!task) return;
    setBusy(true);
    try {
      await apiPost('/api/tasks/resolve', {
        task_id: task.task_id,
        resolution: task.state === 'needs_input' ? 'completed' : 'acknowledged',
        note: 'Resolved cleanly from Task Detail Drawer',
      });
      toast.success(tr(lang, 'Task resolved cleanly', '已处理并结束阻断状态'));
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  const handleRetry = async () => {
    if (!task) return;
    setBusy(true);
    try {
      await apiPost('/api/tasks/dispatch', {
        member: task.member,
        project_dir: task.project_dir,
        title: `[Retry] ${task.title}`,
        prompt: task.prompt,
        batch_id: task.batch_id || undefined,
        async: true,
      });
      toast.success(tr(lang, `Re-dispatched to ${task.member}`, `已重新派发给 ${task.member}`));
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  const handleCancelConfirm = async () => {
    if (!task) return;
    setBusy(true);
    try {
      await apiPost('/api/tasks/cancel', {
        task_id: task.task_id,
        reason: 'Cancelled by operator in Task Drawer',
      });
      toast.success(tr(lang, 'Task cancelled', '任务已终止'));
      setConfirmCancel(false);
      onRefresh();
      onClose();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  const resolvable = Boolean(task && ['needs_input', 'stalled', 'uncertain', 'failed'].includes(task.state));
  const cancellable = Boolean(task && !['completed', 'cancelled', 'rerouted'].includes(task.state));
  const logs = logsQuery.data?.logs || [];

  return (
    <>
      <DetailDrawer
        open={open}
        title={task?.title || taskId || tr(lang, 'Task Detail', '任务详情')}
        subtitle={task ? `${task.member} | ${task.state} | ${task.task_id}` : taskId || undefined}
        onClose={onClose}
      >
        {/* Status Summary & Actions */}
        {task && (
          <section className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-[var(--bg-elevated)]">
                  {task.member}
                </span>
                <span
                  className={`font-mono text-[11px] px-2 py-0.5 rounded ${
                    task.state === 'completed'
                      ? 'bg-emerald-500/15 text-[var(--status-ok)]'
                      : ['failed', 'needs_input', 'stalled'].includes(task.state)
                        ? 'bg-red-500/15 text-[var(--status-err)]'
                        : 'bg-amber-500/15 text-[var(--status-warn)]'
                  }`}
                >
                  {task.state}
                </span>
              </div>
              {task.branch_name && (
                <span className="font-mono text-[11px] text-[var(--text-muted)] truncate max-w-[220px]">
                  {task.branch_name}
                </span>
              )}
            </div>

            {task.error_message && (
              <div className="p-2 rounded bg-red-500/10 border border-red-500/30 text-[11px] text-[var(--status-err)] font-mono">
                {task.error_message}
              </div>
            )}
            {task.result_text && (
              <div className="p-2 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[11px] text-[var(--text-secondary)]">
                {task.result_text}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              {resolvable && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleResolve}
                  className="btn-press flex items-center gap-1 px-2.5 py-1 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
                >
                  <Check className="w-3 h-3" />
                  {task.state === 'needs_input'
                    ? tr(lang, 'Take Control Done', '接管完成')
                    : tr(lang, 'Mark Resolved', '标记已处理')}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={handleRetry}
                className="btn-press flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
              >
                <RotateCcw className="w-3 h-3" />
                {tr(lang, 'Re-dispatch', '重派同类任务')}
              </button>
              {cancellable && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmCancel(true)}
                  className="btn-press flex items-center gap-1 px-2.5 py-1 rounded border border-red-500/40 text-[var(--status-err)] hover:bg-red-500/10 ml-auto"
                >
                  <Trash2 className="w-3 h-3" />
                  {tr(lang, 'Cancel Run', '终止任务')}
                </button>
              )}
            </div>
          </section>
        )}

        {/* 1. Mid-Flight Steering Queue */}
        <section className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] space-y-2.5 text-xs">
          <h4 className="font-semibold flex items-center gap-1.5">
            <Navigation className="w-3.5 h-3.5 text-[var(--status-info)]" />
            {tr(lang, 'Mid-Flight Steering Note', '中途递纸条纠偏（免中断重启）')}
          </h4>
          <form onSubmit={sendSteer} className="space-y-2">
            <div className="flex gap-2">
              <select
                aria-label="Steering priority"
                value={steerPriority}
                onChange={(e) => setSteerPriority(e.target.value as 'urgent' | 'high' | 'normal')}
                className="px-2 py-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[11px]"
              >
                <option value="urgent">urgent</option>
                <option value="high">high</option>
                <option value="normal">normal</option>
              </select>
              <input
                value={steerText}
                onChange={(e) => setSteerText(e.target.value)}
                placeholder={tr(lang, 'Inject constraint without killing run...', '直接补充约束条件或修正方向...')}
                className="flex-1 px-2.5 py-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-xs"
              />
              <button
                type="submit"
                disabled={busy || !steerText.trim()}
                className="btn-press px-3 py-1.5 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium"
              >
                {tr(lang, 'Steer', '发送')}
              </button>
            </div>
          </form>

          {(steerQuery.data?.notes || []).length > 0 && (
            <div className="space-y-1.5 max-h-32 overflow-y-auto">
              {(steerQuery.data?.notes || []).map((n) => (
                <div
                  key={n.steering_id}
                  className="p-2 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-[10px] text-[var(--text-muted)]">
                      {n.priority} | {n.status} | {n.actor}
                    </div>
                    <div className="text-[11px] truncate">{n.instruction}</div>
                  </div>
                  {n.status === 'pending' && (
                    <button
                      type="button"
                      onClick={() => ackSteer(n.steering_id)}
                      className="btn-press px-2 py-0.5 rounded border border-[var(--border-hairline)] text-[10px] hover:bg-[var(--bg-hover)] shrink-0"
                    >
                      Ack
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 2. Typed Handoff Contracts */}
        <section className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] space-y-2 text-xs">
          <h4 className="font-semibold flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />
            {tr(lang, 'Typed Handoff Contracts', '结构化交接契约校验')}
          </h4>
          {(handoffQuery.data?.handoffs || []).length === 0 ? (
            <div className="text-[11px] text-[var(--text-muted)]">
              {tr(lang, 'No handoff contract recorded for this task yet.', '该任务暂未绑定下游交接契约。')}
            </div>
          ) : (
            <div className="space-y-1.5">
              {(handoffQuery.data?.handoffs || []).map((h) => (
                <div key={h.contract_id} className="p-2 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] space-y-1">
                  <div className="flex items-center justify-between font-mono text-[10px]">
                    <span>{h.from_task_id} {'->'} {h.to_task_id || 'next'}</span>
                    <span className={h.validation_status === 'valid' ? 'text-[var(--status-ok)]' : 'text-[var(--status-err)]'}>
                      {h.validation_status}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    files: {h.files_touched.join(', ') || 'none'}
                  </div>
                  {Array.isArray(h.validation_errors) && h.validation_errors.length > 0 && (
                    <div className="text-[10px] text-[var(--status-err)]">{h.validation_errors.join(' | ')}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 3. Causal Trace Replay */}
        <section className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] space-y-2 text-xs">
          <h4 className="font-semibold flex items-center gap-1.5">
            <GitCommitHorizontal className="w-3.5 h-3.5 text-[var(--status-ok)]" />
            {tr(lang, 'Causal Trace Replay', '因果链时间线回放')}
          </h4>
          <div className="space-y-1.5 max-h-40 overflow-y-auto">
            {(traceQuery.data?.steps || []).map((st, idx) => (
              <div key={`${st.kind}-${idx}`} className="flex items-start justify-between gap-2 py-1 border-b border-[var(--border-hairline)] last:border-b-0">
                <div className="min-w-0">
                  <span className="font-mono text-[10px] text-[var(--text-muted)] mr-1.5">[{st.kind}]</span>
                  <span className="text-[11px] text-[var(--text-primary)]">{st.label}</span>
                </div>
                <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0">{st.state}</span>
              </div>
            ))}
            {(traceQuery.data?.steps || []).length === 0 && (
              <div className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'No trace steps yet.', '暂无因果回放记录')}</div>
            )}
          </div>
        </section>

        {/* 4. Test Tampering Guard */}
        <section className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <h4 className="font-semibold flex items-center gap-1.5">
              <FileWarning className="w-3.5 h-3.5 text-[var(--status-warn)]" />
              {tr(lang, 'Diff Test-Tampering Guard', '防篡改测试与逃逸扫描')}
            </h4>
            <button
              type="button"
              onClick={runTamperScan}
              className="btn-press px-2 py-1 rounded border border-[var(--border-hairline)] text-[11px] hover:bg-[var(--bg-hover)]"
            >
              {tr(lang, 'Scan Diff', '扫描 Diff')}
            </button>
          </div>
          <textarea
            rows={2}
            value={diffText}
            onChange={(e) => setDiffText(e.target.value)}
            placeholder={tr(lang, 'Paste unified diff snippet to check for skipped tests or relaxed assertions...', '粘贴 diff 片段检测是否存在跳过断言或修改测试放行...')}
            className="w-full px-2 py-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] font-mono text-[11px]"
          />
          {tamperReport && (
            <div className={`p-2 rounded text-[11px] font-mono ${!tamperReport.tampered ? 'bg-emerald-500/10 text-[var(--status-ok)]' : 'bg-red-500/10 text-[var(--status-err)]'}`}>
              {!tamperReport.tampered
                ? 'CLEAN: no test-skip / assertion-relaxation markers found'
                : `FLAGGED (${tamperReport.findings_count}, ${tamperReport.severity}): ${tamperReport.findings.map((f) => `${f.rule}@L${f.line}`).join(' | ')}`}
            </div>
          )}
        </section>

        {/* 5. Live Logs */}
        <section className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] space-y-2 text-xs">
          <h4 className="font-semibold flex items-center gap-1.5">
            <Terminal className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            {tr(lang, 'Execution Output Logs', '实时执行日志')}
          </h4>
          <pre className="p-2.5 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] font-mono text-[11px] max-h-48 overflow-auto whitespace-pre-wrap break-all">
            {logs.length > 0
              ? logs.map((l) => `[${l.stream || 'out'}] ${l.text}`).join('\n')
              : tr(lang, 'No log lines recorded yet.', '暂无日志输出')}
          </pre>
        </section>
      </DetailDrawer>

      <ConfirmModal
        open={confirmCancel}
        title={tr(lang, 'Cancel Background Task', '确认终止当前任务')}
        description={tr(
          lang,
          `This sends cancel signal to ${task?.task_id || 'this task'} and releases active run leases.`,
          `将向任务 ${task?.task_id || ''} 发送终止信号并清理占用的执行状态。`,
        )}
        confirmLabel={tr(lang, 'Confirm Cancel', '确认终止')}
        cancelLabel={tr(lang, 'Keep Running', '继续执行')}
        danger
        busy={busy}
        onConfirm={handleCancelConfirm}
        onCancel={() => setConfirmCancel(false)}
      />
    </>
  );
}
