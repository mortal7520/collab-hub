import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Check,
  ChevronDown,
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
import { formatRelativeTime, formatStateLabel, Lang, tr } from '../lib/i18n';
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
      toast.success(tr(lang, 'Mid-flight instruction queued', '已递出补充要求'));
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
      toast.success(tr(lang, 'Marked as seen', '已标记收到'));
      steerQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const runTamperScan = async () => {
    const sample = diffText.trim() || '+++ b/test/sample.test.mjs\n+assert.equal(ok, true);\n';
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
        note: 'Resolved cleanly from TaskDrawer',
      });
      toast.success(tr(lang, 'Updated cleanly', '状态已更新'));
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
        title: `${task.title}`,
        prompt: task.prompt,
        batch_id: task.batch_id || undefined,
        async: true,
      });
      toast.success(tr(lang, `Re-dispatched to ${task.member}`, `已重新派给 ${task.member}`));
      onRefresh();
      onClose();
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
      await apiPost('/api/tasks/cancel', { task_id: task.task_id, reason: 'Cancelled by operator from workbench' });
      toast.success(tr(lang, 'Cancellation requested', '已发送终止信号'));
      setConfirmCancel(false);
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  const logs = logsQuery.data?.logs || [];
  const resolvable = task && ['needs_input', 'stalled', 'failed', 'uncertain'].includes(task.state);
  const cancellable = task && ['running', 'dispatching', 'dispatched', 'created'].includes(task.state);
  const steerNotes = steerQuery.data?.notes || [];
  const handoffs = handoffQuery.data?.handoffs || [];
  const traceSteps = traceQuery.data?.steps || [];

  return (
    <>
      <DetailDrawer
        open={open}
        title={task?.title || taskId || tr(lang, 'Task Details', '任务详情')}
        subtitle={task ? `${task.member}  |  ${formatStateLabel(lang, task.state)}  |  ${formatRelativeTime(lang, task.updated_at || task.created_at)}` : ''}
        onClose={onClose}
      >
        {task && (
          <section className="space-y-3 text-[13px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className={`px-2.5 py-0.5 rounded-md text-xs font-medium ${
                  task.state === 'completed'
                    ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'
                    : ['failed', 'needs_input', 'stalled', 'uncertain'].includes(task.state)
                      ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]'
                      : 'bg-[var(--status-warn-bg)] text-[var(--status-warn)]'
                }`}>
                  {formatStateLabel(lang, task.state)}
                </span>
                <span className="text-xs font-medium text-[var(--text-secondary)]">{task.member}</span>
              </div>
              {task.branch_name && (
                <span className="font-mono text-[11px] px-2 py-0.5 rounded-md subtle-band text-[var(--text-secondary)]">
                  {task.branch_name}
                </span>
              )}
            </div>

            {task.error_message && (
              <div className="p-3 rounded-xl bg-[var(--status-err-bg)] text-xs text-[var(--status-err)] leading-relaxed">
                {task.error_message}
              </div>
            )}
            {task.result_text && (
              <div className="p-3.5 rounded-xl subtle-band text-xs text-[var(--text-primary)] leading-relaxed">
                {task.result_text}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              {resolvable && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleResolve}
                  className="btn-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg accent-btn text-xs font-medium"
                >
                  <Check className="w-3.5 h-3.5" />
                  {task.state === 'needs_input'
                    ? tr(lang, 'Mark Done', '接管完成')
                    : tr(lang, 'Acknowledge', '标记已处理')}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={handleRetry}
                className="btn-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg ghost-btn text-xs"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {tr(lang, 'Re-run', '重派同类任务')}
              </button>
              {cancellable && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmCancel(true)}
                  className="btn-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--border-hairline)] text-xs text-[var(--status-err)] hover:bg-[var(--status-err-bg)] ml-auto"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {tr(lang, 'Stop', '终止任务')}
                </button>
              )}
            </div>
          </section>
        )}

        {/* Primary Interaction: Mid-Flight Steering */}
        <section className="subtle-band rounded-2xl p-4 space-y-3 text-xs">
          <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
            <Navigation className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            <span>{tr(lang, 'Mid-Flight Note (Steer without restarting)', '中途给助手递纸条（不用停掉重来）')}</span>
          </div>
          <form onSubmit={sendSteer} className="flex gap-2">
            <select
              aria-label={tr(lang, 'Steering priority', '纠偏优先级')}
              value={steerPriority}
              onChange={(e) => setSteerPriority(e.target.value as 'urgent' | 'high' | 'normal')}
              className="px-2.5 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-xs"
            >
              <option value="urgent">{tr(lang, 'Urgent', '加急')}</option>
              <option value="high">{tr(lang, 'High', '优先')}</option>
              <option value="normal">{tr(lang, 'Normal', '常规')}</option>
            </select>
            <input
              value={steerText}
              onChange={(e) => setSteerText(e.target.value)}
              placeholder={tr(lang, 'Add constraint or course-correction...', '补充要求、提醒避坑或调整方向...')}
              className="flex-1 px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-xs"
            />
            <button
              type="submit"
              disabled={busy || !steerText.trim()}
              className="btn-press px-3.5 py-1.5 rounded-lg accent-btn font-medium shrink-0"
            >
              {tr(lang, 'Send', '发送')}
            </button>
          </form>

          {steerNotes.length > 0 && (
            <div className="space-y-1.5 max-h-36 overflow-y-auto pt-1">
              {steerNotes.map((n) => (
                <div
                  key={n.steering_id}
                  className="p-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-hairline)] flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-[11px] text-[var(--text-muted)]">
                      {formatStateLabel(lang, n.status)} | {n.priority === 'urgent' ? tr(lang, 'Urgent', '加急') : n.priority === 'high' ? tr(lang, 'High', '优先') : tr(lang, 'Normal', '常规')}
                    </div>
                    <div className="text-xs text-[var(--text-primary)] mt-0.5 break-words">{n.instruction}</div>
                  </div>
                  {n.status === 'pending' && (
                    <button
                      type="button"
                      onClick={() => ackSteer(n.steering_id)}
                      className="btn-press px-2.5 py-1 rounded-lg ghost-btn text-[11px] shrink-0"
                    >
                      {tr(lang, 'Mark Seen', '已读')}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Secondary Collapsible Accordions */}
        <div className="space-y-2.5 text-xs">
          <details className="paper-card rounded-xl px-4 py-3 group" open={handoffs.length > 0}>
            <summary className="cursor-pointer list-none flex items-center justify-between font-medium">
              <span className="flex items-center gap-2">
                <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                {tr(lang, `Handoff Contracts (${handoffs.length})`, `交接契约校验 (${handoffs.length})`)}
              </span>
              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] transition-transform group-open:rotate-180" />
            </summary>
            <div className="pt-3 space-y-2">
              {handoffs.length === 0 ? (
                <div className="text-[var(--text-muted)]">{tr(lang, 'No handoff record for this run.', '暂未记录交接契约')}</div>
              ) : handoffs.map((h) => (
                <div key={h.contract_id} className="p-2.5 rounded-lg subtle-band space-y-1">
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span>{h.from_task_id} {'->'} {h.to_task_id || 'next'}</span>
                    <span className={h.validation_status === 'valid' ? 'text-[var(--status-ok)]' : 'text-[var(--status-err)]'}>
                      {formatStateLabel(lang, h.validation_status)}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {tr(lang, 'Files', '涉及文件')}: {h.files_touched.join(', ') || tr(lang, 'none', '无')}
                  </div>
                  {Array.isArray(h.validation_errors) && h.validation_errors.length > 0 && (
                    <div className="text-[11px] text-[var(--status-err)]">{h.validation_errors.join(' | ')}</div>
                  )}
                </div>
              ))}
            </div>
          </details>

          <details className="paper-card rounded-xl px-4 py-3 group" open={traceSteps.length > 0}>
            <summary className="cursor-pointer list-none flex items-center justify-between font-medium">
              <span className="flex items-center gap-2">
                <GitCommitHorizontal className="w-3.5 h-3.5 text-[var(--status-info)]" />
                {tr(lang, `Timeline Replay (${traceSteps.length})`, `执行因果轨迹回放 (${traceSteps.length})`)}
              </span>
              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] transition-transform group-open:rotate-180" />
            </summary>
            <div className="pt-3 space-y-1.5 max-h-44 overflow-y-auto">
              {traceSteps.length === 0 ? (
                <div className="text-[var(--text-muted)]">{tr(lang, 'No timeline events yet.', '暂无轨迹事件')}</div>
              ) : traceSteps.map((st, idx) => (
                <div key={`${st.kind}-${idx}`} className="flex items-start justify-between gap-2 py-1 hairline-b last:border-b-0">
                  <div className="min-w-0 text-[var(--text-primary)]">{st.label}</div>
                  <span className="text-[11px] text-[var(--text-muted)] shrink-0">{formatStateLabel(lang, st.state)}</span>
                </div>
              ))}
            </div>
          </details>

          <details className="paper-card rounded-xl px-4 py-3 group">
            <summary className="cursor-pointer list-none flex items-center justify-between font-medium">
              <span className="flex items-center gap-2">
                <FileWarning className="w-3.5 h-3.5 text-[var(--status-warn)]" />
                {tr(lang, 'Diff Test-Tampering Check', '代码 Diff 防改测试放行扫描')}
              </span>
              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] transition-transform group-open:rotate-180" />
            </summary>
            <div className="pt-3 space-y-2">
              <textarea
                rows={2}
                value={diffText}
                onChange={(e) => setDiffText(e.target.value)}
                placeholder={tr(lang, 'Paste git diff here to verify no test skips or weakened assertions...', '粘贴 diff 文本，检查有没有悄悄跳过测试或放宽断言...')}
                className="w-full px-3 py-2 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono text-[11px]"
              />
              <button
                type="button"
                onClick={runTamperScan}
                className="btn-press px-3 py-1.5 rounded-lg ghost-btn text-xs"
              >
                {tr(lang, 'Run Diff Scan', '开始扫描 Diff')}
              </button>
              {tamperReport && (
                <div className={`p-2.5 rounded-lg text-[11px] font-mono ${!tamperReport.tampered ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]' : 'bg-[var(--status-err-bg)] text-[var(--status-err)]'}`}>
                  {!tamperReport.tampered
                    ? tr(lang, 'CLEAN: no test-skip or assertion-relaxation markers found', '扫描通过：未发现跳过测试或弱化断言标记')
                    : tr(
                        lang,
                        `FLAGGED (${tamperReport.findings_count}, ${tamperReport.severity}): ${tamperReport.findings.map((f) => `${f.rule}@L${f.line}`).join(' | ')}`,
                        `发现风险 (${tamperReport.findings_count} 处, ${tamperReport.severity}): ${tamperReport.findings.map((f) => `${f.rule}@L${f.line}`).join(' | ')}`,
                      )}
                </div>
              )}
            </div>
          </details>

          <details className="paper-card rounded-xl px-4 py-3 group" open={logs.length > 0}>
            <summary className="cursor-pointer list-none flex items-center justify-between font-medium">
              <span className="flex items-center gap-2">
                <Terminal className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
                {tr(lang, `Run Logs (${logs.length})`, `实时执行日志 (${logs.length})`)}
              </span>
              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] transition-transform group-open:rotate-180" />
            </summary>
            <pre className="mt-3 p-3 rounded-xl subtle-band font-mono text-[11px] max-h-52 overflow-auto whitespace-pre-wrap break-all">
              {logs.length > 0
                ? logs.map((l) => `[${l.stream || 'out'}] ${l.text}`).join('\n')
                : tr(lang, 'No log lines recorded yet.', '暂无日志输出')}
            </pre>
          </details>
        </div>
      </DetailDrawer>

      <ConfirmModal
        open={confirmCancel}
        title={tr(lang, 'Stop Running Task?', '确认终止当前任务？')}
        description={tr(
          lang,
          `This stops ${task?.task_id || 'this task'} and frees any locks held by it.`,
          `将向任务 ${task?.task_id || ''} 发送停止信号，并清理它占用的分支与资源。`,
        )}
        confirmLabel={tr(lang, 'Stop Task', '确认终止')}
        cancelLabel={tr(lang, 'Keep Running', '继续执行')}
        danger
        busy={busy}
        onConfirm={handleCancelConfirm}
        onCancel={() => setConfirmCancel(false)}
      />
    </>
  );
}
