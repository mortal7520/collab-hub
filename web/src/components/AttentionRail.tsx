import { useState } from 'react';
import { AlertTriangle, Bot, Check, ChevronDown, ChevronRight, GitBranch, Hand, ShieldAlert, X } from 'lucide-react';
import { ActionButton, Badge, CollapsibleSection, SelectableRow, statusTone } from './ui';
import { apiPost } from '../lib/api';
import { stopAnd, useApiAction } from '../lib/hooks';
import { formatKindLabel, formatRelativeTime, formatStateLabel, type Lang, tr } from '../lib/i18n';
import type { AttentionItem, MemberStatus, ReviewInbox, TaskRow, V5TopologyPayload } from '../lib/types';
import type { SelectedEntity } from '../stores/useWorkbenchStore';

interface WorktreeSummary { task_id: string; member: string; branch_name: string; verify_status?: string | null }

function memberDotTone(state: string): string {
  const s = String(state || '').toLowerCase();
  if (['working', 'running', 'busy'].includes(s)) return 'bg-[var(--sky-accent)]';
  if (['needs_input', 'needs_you', 'blocked'].includes(s)) return 'bg-[var(--status-warn)]';
  if (['error', 'failed'].includes(s)) return 'bg-[var(--status-err)]';
  return ['online', 'idle', 'ready'].includes(s) ? 'bg-[var(--status-ok)]' : 'bg-[var(--text-muted)]';
}

function MemberRow({ member: m, active, optional = false, label, onSelect }: { member: MemberStatus; active: boolean; optional?: boolean; label: string; onSelect: () => void }) {
  return (
    <SelectableRow active={active} onSelect={onSelect} data-rail-member={m.member} className={`w-full px-3 py-1.5 flex items-center justify-between gap-2 ${optional ? 'opacity-80' : ''}`}>
      <span className="flex items-center gap-2 min-w-0">
        <span className={`w-2 h-2 rounded-sm shrink-0 ${memberDotTone(m.state)}`} />
        <span className={`${optional ? 'text-[11px] text-[var(--text-secondary)]' : 'text-[12px] text-[var(--text-primary)]'} font-medium truncate`}>{m.name || m.member}</span>
      </span>
      <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0">{label}</span>
    </SelectableRow>
  );
}

export function AttentionRail({ lang, inbox, members, topology, worktrees, tasks, selectedEntity, onSelectEntity, onRefresh }: {
  lang: Lang;
  inbox: ReviewInbox | undefined;
  members: MemberStatus[];
  topology: V5TopologyPayload | undefined;
  worktrees: WorktreeSummary[];
  tasks: TaskRow[];
  selectedEntity: SelectedEntity;
  onSelectEntity: (entity: SelectedEntity) => void;
  onRefresh: () => void;
}) {
  const { busy, run } = useApiAction();
  const [showOptional, setShowOptional] = useState(false);
  const [open, setOpen] = useState({ approvals: true, hands: true, worktrees: true, recovery: true, fleet: true });
  const toggle = (k: keyof typeof open) => setOpen((p) => ({ ...p, [k]: !p[k] }));

  const primaryMembers = members.filter((m) => String(m.state || '').toLowerCase() !== 'unconfigured');
  const optionalBridges = members.filter((m) => String(m.state || '').toLowerCase() === 'unconfigured');
  const p0 = inbox?.p0 || [];
  const p1 = inbox?.p1 || [];
  const approvals = p0.filter((i) => i.kind === 'approval');
  const humanActions = p0.filter((i) => i.kind !== 'approval');

  const agentNodeMap = new Map<string, { activeTasks: number; primaryTaskId: string | null }>();
  for (const n of topology?.nodes || []) {
    if (n.kind === 'agent') {
      agentNodeMap.set(String(n.meta?.member || n.label || '').toLowerCase(), {
        activeTasks: Number(n.meta?.active_tasks || 0),
        primaryTaskId: typeof n.meta?.primary_task_id === 'string' ? n.meta.primary_task_id : null,
      });
    }
  }

  const handleApproval = (item: AttentionItem, decision: 'approved' | 'rejected') =>
    run(() => apiPost('/api/approvals/resume', { approval_id: item.id, decision }), {
      key: `${item.id}:${decision}`,
      success: decision === 'approved' ? tr(lang, 'Approval granted', '已放行该审批') : tr(lang, 'Approval rejected', '已拒绝该审批'),
      onSuccess: onRefresh,
    });

  const handleResolve = (item: AttentionItem) =>
    item.task_id && run(() => apiPost('/api/tasks/resolve', { task_id: item.task_id, resolution: item.kind === 'needs_input' ? 'completed' : 'acknowledged', note: 'Resolved cleanly from Attention Rail' }), {
      key: `resolve:${item.id}`,
      success: tr(lang, 'Marked resolved', '已确认更新任务状态'),
      onSuccess: onRefresh,
    });

  const handleDismiss = (item: AttentionItem) =>
    run(() => apiPost('/api/v4/inbox/dismiss', { kind: item.kind, target_id: item.id }), {
      key: `dismiss:${item.id}`,
      success: tr(lang, 'Item dismissed', '已暂存或忽略'),
      onSuccess: onRefresh,
    });

  const selectedTaskId = selectedEntity?.kind === 'task' ? selectedEntity.id : selectedEntity && 'taskId' in selectedEntity ? selectedEntity.taskId || null : null;

  return (
    <aside className="workbench-pane h-full flex flex-col overflow-hidden text-xs">
      <div className="px-3 py-2 hairline-b flex items-center justify-between gap-2 shrink-0">
        <span className="text-[12px] font-semibold text-[var(--text-primary)]">{tr(lang, 'Attention & Fleet', '收件箱与舰队')}</span>
        <Badge mono>P0 {p0.length}</Badge>
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-hairline)]">
        <CollapsibleSection open={open.approvals} onToggle={() => toggle('approvals')} icon={<ShieldAlert className="w-3 h-3 text-[var(--status-err)]" />} title={tr(lang, 'Needs Approval', '待安全审批')} count={approvals.length}>
          {approvals.length === 0 ? (
            <p className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">{tr(lang, 'No pending safety brakes.', '暂无挂起的审批闸门')}</p>
          ) : approvals.map((item) => (
            <SelectableRow key={item.id} active={selectedEntity?.kind === 'gate' && selectedEntity.id === item.id} onSelect={() => onSelectEntity({ kind: 'gate', id: item.id, taskId: item.task_id || undefined, gateKind: 'approval' })} className="px-3 py-2">
              <div className="flex items-center justify-between gap-2"><Badge tone="err" mono>{item.agent}</Badge><span className="text-[10px] text-[var(--text-muted)]">{formatRelativeTime(lang, item.wait_ms || 0)}</span></div>
              <p className="mt-1 text-[11px] leading-snug text-[var(--text-primary)] line-clamp-2">{item.one_liner}</p>
              <div className="mt-1.5 flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                <ActionButton variant="ok" size="xs" disabled={busy} icon={<Check className="w-3 h-3" />} onClick={() => handleApproval(item, 'approved')}>{tr(lang, 'Approve', '批准')}</ActionButton>
                <ActionButton variant="ghost" size="xs" disabled={busy} icon={<X className="w-3 h-3" />} onClick={() => handleApproval(item, 'rejected')}>{tr(lang, 'Reject', '拒绝')}</ActionButton>
              </div>
            </SelectableRow>
          ))}
        </CollapsibleSection>

        <CollapsibleSection open={open.hands} onToggle={() => toggle('hands')} icon={<Hand className="w-3 h-3 text-[var(--status-warn)]" />} title={tr(lang, 'Needs Your Hands', '待人工接入')} count={humanActions.length}>
          {humanActions.length === 0 ? (
            <p className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">{tr(lang, 'No interactive handoffs waiting.', '暂无等待登录或确认的任务')}</p>
          ) : humanActions.map((item) => (
            <SelectableRow key={item.id} active={item.task_id != null && selectedTaskId === item.task_id} onSelect={() => item.task_id && onSelectEntity({ kind: 'task', id: item.task_id, member: item.agent })} className="px-3 py-2">
              <div className="flex items-center justify-between gap-2"><Badge tone="warn" mono>{item.agent}</Badge><span className="text-[10px] text-[var(--text-muted)]">{formatKindLabel(lang, item.kind)}</span></div>
              <p className="mt-1 text-[11px] leading-snug text-[var(--text-primary)] line-clamp-2">{item.one_liner}</p>
              {item.task_id && (
                <div className="mt-1.5 flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                  <ActionButton variant="accent" size="xs" disabled={busy} icon={<Check className="w-3 h-3" />} onClick={() => handleResolve(item)}>{tr(lang, 'Mark Done', '标记已完成')}</ActionButton>
                </div>
              )}
            </SelectableRow>
          ))}
        </CollapsibleSection>

        <CollapsibleSection open={open.worktrees} onToggle={() => toggle('worktrees')} icon={<GitBranch className="w-3 h-3 text-[var(--sky-accent)]" />} title={tr(lang, 'Active Worktrees', '活跃隔离分支')} count={worktrees.length}>
          {worktrees.length === 0 ? (
            <p className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">{tr(lang, 'No active worktrees.', '暂无活跃工作分支')}</p>
          ) : worktrees.map((wt) => (
            <SelectableRow key={wt.task_id} active={selectedTaskId === wt.task_id} data-rail-worktree={wt.task_id} onSelect={() => onSelectEntity({ kind: 'worktree', id: wt.task_id, taskId: wt.task_id, member: wt.member })} className="px-3 py-2">
              <div className="flex items-center justify-between gap-1.5">
                <span className="font-mono text-[11px] font-medium text-[var(--text-primary)] truncate">{wt.branch_name}</span>
                <Badge tone={statusTone(wt.verify_status || 'pending')} mono className="shrink-0">{formatStateLabel(lang, wt.verify_status || 'pending')}</Badge>
              </div>
              <div className="mt-0.5 text-[10px] text-[var(--text-muted)] truncate">{wt.member} | {wt.task_id}</div>
            </SelectableRow>
          ))}
        </CollapsibleSection>

        {p1.length > 0 && (
          <CollapsibleSection open={open.recovery} onToggle={() => toggle('recovery')} icon={<AlertTriangle className="w-3 h-3 text-[var(--status-warn)]" />} title={tr(lang, 'Warnings & Recovery', '碰撞与恢复提示')} count={p1.length}>
            {p1.map((item) => (
              <SelectableRow key={item.id} onSelect={() => item.task_id && onSelectEntity({ kind: 'task', id: item.task_id, member: item.agent })} className="px-3 py-1.5 flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-mono text-[10px] text-[var(--status-warn)]">{item.agent}</div>
                  <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2">{item.one_liner}</p>
                </div>
                {item.actions?.includes('dismiss') && (
                  <button type="button" onClick={stopAnd(() => handleDismiss(item))} className="px-1.5 py-0.5 rounded ghost-btn text-[10px] shrink-0">{tr(lang, 'Ignore', '忽略')}</button>
                )}
              </SelectableRow>
            ))}
          </CollapsibleSection>
        )}

        <CollapsibleSection open={open.fleet} onToggle={() => toggle('fleet')} icon={<Bot className="w-3 h-3 text-[var(--text-muted)]" />} title={tr(lang, 'Fleet Roster', '实时成员队列')} count={primaryMembers.length}>
          {primaryMembers.map((m) => {
            const info = agentNodeMap.get(m.member.toLowerCase());
            const primaryTask = info?.primaryTaskId || tasks.find((t) => t.member === m.member && ['running', 'needs_input', 'dispatched'].includes(t.state))?.task_id || tasks.find((t) => t.member === m.member)?.task_id;
            const label = info && info.activeTasks > 0 ? tr(lang, `${info.activeTasks} active`, `${info.activeTasks} 进行中`) : formatStateLabel(lang, m.state || 'idle');
            return <MemberRow key={m.member} member={m} active={selectedEntity?.kind === 'agent' && selectedEntity.member === m.member} label={label} onSelect={() => onSelectEntity({ kind: 'agent', id: m.member, member: m.member, taskId: primaryTask })} />;
          })}

          {optionalBridges.length > 0 && (
            <div className="mt-1 border-t border-[var(--border-hairline)]/60 pt-1">
              <button type="button" aria-expanded={showOptional} onClick={() => setShowOptional((v) => !v)} className="w-full px-3 py-1 flex items-center gap-1 text-[10px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]">
                {showOptional ? <ChevronDown className="w-2.5 h-2.5" /> : <ChevronRight className="w-2.5 h-2.5" />}
                <span>{tr(lang, `Optional Bridges (${optionalBridges.length})`, `可选桥接 (${optionalBridges.length})`)}</span>
              </button>
              {showOptional && optionalBridges.map((m) => (
                <MemberRow key={m.member} member={m} active={selectedEntity?.kind === 'agent' && selectedEntity.member === m.member} optional label={formatStateLabel(lang, m.state || 'unconfigured')} onSelect={() => onSelectEntity({ kind: 'agent', id: m.member, member: m.member })} />
              ))}
            </div>
          )}

          {tasks.length > 0 && (
            <div className="mt-2 pt-1.5 border-t border-[var(--border-hairline)]">
              <div className="px-3 py-1 text-[10px] font-medium text-[var(--text-muted)]">{tr(lang, 'Recent Tasks', '最近任务')}</div>
              {tasks.slice(0, 8).map((t) => (
                <SelectableRow key={t.task_id} active={selectedTaskId === t.task_id} data-rail-task={t.task_id} onSelect={() => onSelectEntity({ kind: 'task', id: t.task_id, member: t.member })} className="px-3 py-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-[var(--text-primary)] truncate">{t.title || t.task_id}</span>
                    <span className="text-[10px] text-[var(--text-muted)] shrink-0">{formatRelativeTime(lang, t.updated_at || t.created_at)}</span>
                  </div>
                  <div className="text-[10px] font-mono text-[var(--text-muted)] truncate">{t.member} | {formatStateLabel(lang, t.state)}</div>
                </SelectableRow>
              ))}
            </div>
          )}
        </CollapsibleSection>
      </div>
    </aside>
  );
}
