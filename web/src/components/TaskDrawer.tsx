import { useState, type ReactNode } from 'react';
import { Check, ChevronDown, FileWarning, GitCommitHorizontal, RotateCcw, ShieldCheck, Terminal, Trash2 } from 'lucide-react';
import { ConfirmModal } from './ConfirmModal';
import { DetailDrawer } from './DetailDrawer';
import { HandoffsList, SteeringSection, useTaskActions } from './TaskControls';
import { ActionButton, Badge, statusTone } from './ui';
import { apiPost } from '../lib/api';
import { usePollingResource } from '../lib/hooks';
import { formatRelativeTime, formatStateLabel, type Lang, tr } from '../lib/i18n';
import { TASK_LOG_TAIL } from '../lib/taskLogFeed';
import type { HandoffContractRow, SteerNote, TamperScanResult, TaskRow, TraceStep } from '../lib/types';
import { useTaskLogs } from '../lib/useTaskLogs';

function Accordion({ icon, title, defaultOpen = false, children }: { icon: ReactNode; title: string; defaultOpen?: boolean; children: ReactNode }) {
  return (
    <details className="paper-card rounded-xl px-4 py-3 group" open={defaultOpen}>
      <summary className="cursor-pointer list-none flex items-center justify-between font-medium">
        <span className="flex items-center gap-2">{icon}{title}</span>
        <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] transition-transform group-open:rotate-180" />
      </summary>
      <div className="pt-3">{children}</div>
    </details>
  );
}

export function TaskDrawer({ taskId, tasks, lang, onClose, onRefresh }: { taskId: string | null; tasks: TaskRow[]; lang: Lang; onClose: () => void; onRefresh: () => void }) {
  const [diffText, setDiffText] = useState('');
  const [tamperReport, setTamperReport] = useState<TamperScanResult | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);

  const task = tasks.find((t) => t.task_id === taskId) || null;
  const open = Boolean(taskId);
  const enc = taskId ? encodeURIComponent(taskId) : '';
  const logs = useTaskLogs(taskId).logs.slice(-TASK_LOG_TAIL);
  const steerQ = usePollingResource<{ notes: SteerNote[] }>(['task-steering', taskId], `/api/v4/steering?task_id=${enc}`, { enabled: open });
  const handoffQ = usePollingResource<{ handoffs: HandoffContractRow[] }>(['task-handoffs', taskId], `/api/v4/handoffs?task_id=${enc}`, { enabled: open });
  const traceQ = usePollingResource<{ steps: TraceStep[] }>(['task-trace', taskId], `/api/v4/trace-replay?task_id=${enc}`, { enabled: open });
  const { busy, run, resolve, retry, cancel } = useTaskActions(lang, task, onRefresh, 'TaskDrawer');

  const handoffs = handoffQ.data?.handoffs || [];
  const traceSteps = traceQ.data?.steps || [];
  const resolvable = task && ['needs_input', 'stalled', 'failed', 'uncertain'].includes(task.state);
  const cancellable = task && ['running', 'dispatching', 'dispatched', 'created'].includes(task.state);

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
              <div className="flex items-center gap-2"><Badge tone={statusTone(task.state)}>{formatStateLabel(lang, task.state)}</Badge><span className="text-xs font-medium text-[var(--text-secondary)]">{task.member}</span></div>
              {task.branch_name && <Badge mono>{task.branch_name}</Badge>}
            </div>
            {task.error_message && <div className="p-3 rounded-xl bg-[var(--status-err-bg)] text-xs text-[var(--status-err)] leading-relaxed">{task.error_message}</div>}
            {task.result_text && <div className="p-3.5 rounded-xl subtle-band text-xs text-[var(--text-primary)] leading-relaxed">{task.result_text}</div>}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {resolvable && (
                <ActionButton variant="accent" size="md" disabled={busy} icon={<Check className="w-3.5 h-3.5" />} onClick={resolve}>
                  {task.state === 'needs_input' ? tr(lang, 'Mark Done', '接管完成') : tr(lang, 'Acknowledge', '标记已处理')}
                </ActionButton>
              )}
              <ActionButton variant="ghost" size="md" disabled={busy} icon={<RotateCcw className="w-3.5 h-3.5" />} onClick={() => retry(onClose)}>{tr(lang, 'Re-run', '重派同类任务')}</ActionButton>
              {cancellable && (
                <ActionButton variant="ghost" size="md" disabled={busy} icon={<Trash2 className="w-3.5 h-3.5" />} onClick={() => setConfirmCancel(true)} className="text-[var(--status-err)] hover:bg-[var(--status-err-bg)] ml-auto">{tr(lang, 'Stop', '终止任务')}</ActionButton>
              )}
            </div>
          </section>
        )}

        <SteeringSection
          lang={lang}
          taskId={taskId}
          notes={steerQ.data?.notes || []}
          variant="drawer"
          onRefetch={() => {
            steerQ.refetch();
            traceQ.refetch();
          }}
        />

        <div className="space-y-2.5 text-xs">
          <Accordion icon={<ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />} title={tr(lang, `Handoff Contracts (${handoffs.length})`, `交接契约校验 (${handoffs.length})`)} defaultOpen={handoffs.length > 0}>
            <HandoffsList lang={lang} handoffs={handoffs} showFiles />
          </Accordion>

          <Accordion icon={<GitCommitHorizontal className="w-3.5 h-3.5 text-[var(--status-info)]" />} title={tr(lang, `Timeline Replay (${traceSteps.length})`, `执行因果轨迹回放 (${traceSteps.length})`)} defaultOpen={traceSteps.length > 0}>
            <div className="space-y-1.5 max-h-44 overflow-y-auto">
              {traceSteps.length === 0 ? <div className="text-[var(--text-muted)]">{tr(lang, 'No timeline events yet.', '暂无轨迹事件')}</div> : traceSteps.map((st, idx) => (
                <div key={`${st.kind}-${idx}`} className="flex items-start justify-between gap-2 py-1 hairline-b last:border-b-0">
                  <div className="min-w-0 text-[var(--text-primary)]">{st.label}</div>
                  <span className="text-[11px] text-[var(--text-muted)] shrink-0">{formatStateLabel(lang, st.state)}</span>
                </div>
              ))}
            </div>
          </Accordion>

          <Accordion icon={<FileWarning className="w-3.5 h-3.5 text-[var(--status-warn)]" />} title={tr(lang, 'Diff Test-Tampering Check', '代码 Diff 防改测试放行扫描')}>
            <div className="space-y-2">
              <textarea rows={2} value={diffText} onChange={(e) => setDiffText(e.target.value)} placeholder={tr(lang, 'Paste git diff here to verify no test skips or weakened assertions...', '粘贴 diff 文本，检查有没有悄悄跳过测试或放宽断言...')} className="w-full px-3 py-2 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono text-[11px]" />
              <ActionButton variant="ghost" size="sm" onClick={() => run(() => apiPost<TamperScanResult>('/api/v4/diff/tamper-check', { diff_text: diffText.trim() || '+++ b/test/sample.test.mjs\n+assert.equal(ok, true);\n' }), { key: 'tamper', onSuccess: setTamperReport })}>
                {tr(lang, 'Run Diff Scan', '开始扫描 Diff')}
              </ActionButton>
              {tamperReport && (
                <div className={`p-2.5 rounded-lg text-[11px] font-mono ${!tamperReport.tampered ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]' : 'bg-[var(--status-err-bg)] text-[var(--status-err)]'}`}>
                  {!tamperReport.tampered
                    ? tr(lang, 'CLEAN: no test-skip or assertion-relaxation markers found', '扫描通过：未发现跳过测试或弱化断言标记')
                    : tr(lang, `FLAGGED (${tamperReport.findings_count}, ${tamperReport.severity}): ${tamperReport.findings.map((f) => `${f.rule}@L${f.line}`).join(' | ')}`, `发现风险 (${tamperReport.findings_count} 处, ${tamperReport.severity}): ${tamperReport.findings.map((f) => `${f.rule}@L${f.line}`).join(' | ')}`)}
                </div>
              )}
            </div>
          </Accordion>

          <Accordion icon={<Terminal className="w-3.5 h-3.5 text-[var(--text-secondary)]" />} title={tr(lang, `Run Logs (${logs.length})`, `实时执行日志 (${logs.length})`)} defaultOpen={logs.length > 0}>
            <pre className="p-3 rounded-xl subtle-band font-mono text-[11px] max-h-52 overflow-auto whitespace-pre-wrap break-all">
              {logs.length > 0 ? logs.map((l) => `[${l.stream || 'out'}] ${l.text}`).join('\n') : tr(lang, 'No log lines recorded yet.', '暂无日志输出')}
            </pre>
          </Accordion>
        </div>
      </DetailDrawer>

      <ConfirmModal open={confirmCancel} title={tr(lang, 'Stop Running Task?', '确认终止当前任务？')} description={tr(lang, `This stops ${task?.task_id || 'this task'} and frees any locks held by it.`, `将向任务 ${task?.task_id || ''} 发送停止信号，并清理它占用的分支与资源。`)} confirmLabel={tr(lang, 'Stop Task', '确认终止')} cancelLabel={tr(lang, 'Keep Running', '继续执行')} danger busy={busy} onConfirm={() => cancel(() => setConfirmCancel(false))} onCancel={() => setConfirmCancel(false)} />
    </>
  );
}
