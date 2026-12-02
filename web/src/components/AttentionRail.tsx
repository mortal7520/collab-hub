import { useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Hand,
  ShieldAlert,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiPost } from '../lib/api';
import { formatKindLabel, formatRelativeTime, formatStateLabel, Lang, tr } from '../lib/i18n';
import type { AttentionItem, MemberStatus, ReviewInbox, TaskRow, V5TopologyPayload } from '../lib/types';
import type { SelectedEntity } from '../stores/useWorkbenchStore';

interface WorktreeSummaryItem {
  task_id: string;
  member: string;
  branch_name: string;
  verify_status?: string | null;
}

interface AttentionRailProps {
  lang: Lang;
  inbox: ReviewInbox | undefined;
  members: MemberStatus[];
  topology: V5TopologyPayload | undefined;
  worktrees: WorktreeSummaryItem[];
  tasks: TaskRow[];
  selectedEntity: SelectedEntity;
  onSelectEntity: (entity: SelectedEntity) => void;
  onRefresh: () => void;
}

function memberDotTone(state: string): string {
  const s = String(state || '').toLowerCase();
  if (s === 'working' || s === 'running' || s === 'busy') return 'bg-[var(--sky-accent)]';
  if (s === 'needs_input' || s === 'needs_you' || s === 'blocked') return 'bg-[var(--status-warn)]';
  if (s === 'error' || s === 'failed') return 'bg-[var(--status-err)]';
  if (s === 'online' || s === 'idle' || s === 'ready') return 'bg-[var(--status-ok)]';
  return 'bg-[var(--text-muted)]';
}

export function AttentionRail({
  lang,
  inbox,
  members,
  topology,
  worktrees,
  tasks,
  selectedEntity,
  onSelectEntity,
  onRefresh,
}: AttentionRailProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showOptionalBridges, setShowOptionalBridges] = useState(false);
  const [openSections, setOpenSections] = useState({
    approvals: true,
    hands: true,
    worktrees: true,
    recovery: true,
    fleet: true,
  });

  const primaryMembers = members.filter((m) => String(m.state || '').toLowerCase() !== 'unconfigured');
  const optionalBridges = members.filter((m) => String(m.state || '').toLowerCase() === 'unconfigured');

  const toggleSection = (key: keyof typeof openSections) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const p0 = inbox?.p0 || [];
  const p1 = inbox?.p1 || [];
  const approvals = p0.filter((item) => item.kind === 'approval');
  const humanActions = p0.filter((item) => item.kind !== 'approval');

  const agentNodeMap = new Map<string, { activeTasks: number; primaryTaskId: string | null }>();
  for (const n of topology?.nodes || []) {
    if (n.kind === 'agent') {
      const mName = String(n.meta?.member || n.label || '').toLowerCase();
      agentNodeMap.set(mName, {
        activeTasks: Number(n.meta?.active_tasks || 0),
        primaryTaskId: typeof n.meta?.primary_task_id === 'string' ? n.meta.primary_task_id : null,
      });
    }
  }

  const handleApproval = async (item: AttentionItem, decision: 'approved' | 'rejected') => {
    setBusyId(`${item.id}:${decision}`);
    try {
      await apiPost('/api/approvals/resume', { approval_id: item.id, decision });
      toast.success(
        decision === 'approved'
          ? tr(lang, 'Approval granted', '已放行该审批')
          : tr(lang, 'Approval rejected', '已拒绝该审批'),
      );
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusyId(null);
    }
  };

  const handleResolveInput = async (item: AttentionItem) => {
    if (!item.task_id) return;
    setBusyId(`resolve:${item.id}`);
    try {
      await apiPost('/api/tasks/resolve', {
        task_id: item.task_id,
        resolution: item.kind === 'needs_input' ? 'completed' : 'acknowledged',
        note: 'Resolved cleanly from Attention Rail',
      });
      toast.success(tr(lang, 'Marked resolved', '已确认更新任务状态'));
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDismiss = async (item: AttentionItem) => {
    setBusyId(`dismiss:${item.id}`);
    try {
      await apiPost('/api/v4/inbox/dismiss', { kind: item.kind, target_id: item.id });
      toast.success(tr(lang, 'Item dismissed', '已暂存或忽略'));
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusyId(null);
    }
  };

  const selectedTaskId =
    selectedEntity?.kind === 'task'
      ? selectedEntity.id
      : selectedEntity && 'taskId' in selectedEntity
        ? selectedEntity.taskId || null
        : null;

  return (
    <aside className="workbench-pane h-full flex flex-col overflow-hidden text-xs">
      <div className="px-3 py-2 hairline-b flex items-center justify-between gap-2 shrink-0">
        <span className="text-[12px] font-semibold text-[var(--text-primary)]">
          {tr(lang, 'Attention & Fleet', '收件箱与舰队')}
        </span>
        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
          P0 {p0.length}
        </span>
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-hairline)]">
        {/* Needs Approval */}
        <section>
          <button
            type="button"
            aria-expanded={openSections.approvals}
            onClick={() => toggleSection('approvals')}
            className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <span className="inline-flex items-center gap-1.5">
              {openSections.approvals ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              <ShieldAlert className="w-3 h-3 text-[var(--status-err)]" />
              <span>{tr(lang, 'Needs Approval', '待安全审批')}</span>
            </span>
            <span className="font-mono text-[10px]">{approvals.length}</span>
          </button>
          {openSections.approvals && (
            <div className="pb-1.5">
              {approvals.length === 0 ? (
                <p className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">
                  {tr(lang, 'No pending safety brakes.', '暂无挂起的审批闸门')}
                </p>
              ) : (
                approvals.map((item) => {
                  const active = selectedEntity?.kind === 'gate' && selectedEntity.id === item.id;
                  const selectGate = () =>
                    onSelectEntity({
                      kind: 'gate',
                      id: item.id,
                      taskId: item.task_id || undefined,
                      gateKind: 'approval',
                    });
                  return (
                    <div
                      key={item.id}
                      role="button"
                      tabIndex={0}
                      onClick={selectGate}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          selectGate();
                        }
                      }}
                      className={`px-3 py-2 cursor-pointer border-l-2 transition-colors ${
                        active
                          ? 'border-l-[var(--sky-accent)] bg-[var(--bg-active)]'
                          : 'border-l-transparent hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--status-err-bg)] text-[var(--status-err)]">
                          {item.agent}
                        </span>
                        <span className="text-[10px] text-[var(--text-muted)]">
                          {formatRelativeTime(lang, item.wait_ms || 0)}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] leading-snug text-[var(--text-primary)] line-clamp-2">
                        {item.one_liner}
                      </p>
                      <div className="mt-1.5 flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          disabled={busyId !== null}
                          onClick={() => handleApproval(item, 'approved')}
                          className="btn-press inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--status-ok-bg)] text-[var(--status-ok)] text-[11px] font-medium"
                        >
                          <Check className="w-3 h-3" />
                          {tr(lang, 'Approve', '批准')}
                        </button>
                        <button
                          type="button"
                          disabled={busyId !== null}
                          onClick={() => handleApproval(item, 'rejected')}
                          className="btn-press inline-flex items-center gap-1 px-2 py-0.5 rounded ghost-btn text-[11px]"
                        >
                          <X className="w-3 h-3" />
                          {tr(lang, 'Reject', '拒绝')}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>

        {/* Needs Your Hands */}
        <section>
          <button
            type="button"
            aria-expanded={openSections.hands}
            onClick={() => toggleSection('hands')}
            className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <span className="inline-flex items-center gap-1.5">
              {openSections.hands ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              <Hand className="w-3 h-3 text-[var(--status-warn)]" />
              <span>{tr(lang, 'Needs Your Hands', '待人工接入')}</span>
            </span>
            <span className="font-mono text-[10px]">{humanActions.length}</span>
          </button>
          {openSections.hands && (
            <div className="pb-1.5">
              {humanActions.length === 0 ? (
                <p className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">
                  {tr(lang, 'No interactive handoffs waiting.', '暂无等待登录或确认的任务')}
                </p>
              ) : (
                humanActions.map((item) => {
                  const active = item.task_id != null && selectedTaskId === item.task_id;
                  const selectItem = () => {
                    if (item.task_id) {
                      onSelectEntity({ kind: 'task', id: item.task_id, member: item.agent });
                    }
                  };
                  return (
                    <div
                      key={item.id}
                      role="button"
                      tabIndex={0}
                      onClick={selectItem}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          selectItem();
                        }
                      }}
                      className={`px-3 py-2 cursor-pointer border-l-2 transition-colors ${
                        active
                          ? 'border-l-[var(--sky-accent)] bg-[var(--bg-active)]'
                          : 'border-l-transparent hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--status-warn-bg)] text-[var(--status-warn)]">
                          {item.agent}
                        </span>
                        <span className="text-[10px] text-[var(--text-muted)]">{formatKindLabel(lang, item.kind)}</span>
                      </div>
                      <p className="mt-1 text-[11px] leading-snug text-[var(--text-primary)] line-clamp-2">
                        {item.one_liner}
                      </p>
                      {item.task_id && (
                        <div className="mt-1.5 flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            disabled={busyId !== null}
                            onClick={() => handleResolveInput(item)}
                            className="btn-press inline-flex items-center gap-1 px-2 py-0.5 rounded accent-btn text-[11px] font-medium"
                          >
                            <Check className="w-3 h-3" />
                            {tr(lang, 'Mark Done', '标记已完成')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>

        {/* Active Worktrees */}
        <section>
          <button
            type="button"
            aria-expanded={openSections.worktrees}
            onClick={() => toggleSection('worktrees')}
            className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <span className="inline-flex items-center gap-1.5">
              {openSections.worktrees ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              <GitBranch className="w-3 h-3 text-[var(--sky-accent)]" />
              <span>{tr(lang, 'Active Worktrees', '活跃隔离分支')}</span>
            </span>
            <span className="font-mono text-[10px]">{worktrees.length}</span>
          </button>
          {openSections.worktrees && (
            <div className="pb-1.5">
              {worktrees.length === 0 ? (
                <p className="px-3 py-1.5 text-[11px] text-[var(--text-muted)]">
                  {tr(lang, 'No active worktrees.', '暂无活跃工作分支')}
                </p>
              ) : (
                worktrees.map((wt) => {
                  const active = selectedTaskId === wt.task_id;
                  const verifyTone =
                    wt.verify_status === 'passed' || wt.verify_status === 'pass'
                      ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'
                      : wt.verify_status === 'failed'
                        ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]'
                        : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]';
                  return (
                    <button
                      key={wt.task_id}
                      type="button"
                      data-rail-worktree={wt.task_id}
                      onClick={() =>
                        onSelectEntity({
                          kind: 'worktree',
                          id: wt.task_id,
                          taskId: wt.task_id,
                          member: wt.member,
                        })
                      }
                      className={`w-full text-left px-3 py-2 border-l-2 transition-colors ${
                        active
                          ? 'border-l-[var(--sky-accent)] bg-[var(--bg-active)]'
                          : 'border-l-transparent hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="font-mono text-[11px] font-medium text-[var(--text-primary)] truncate">
                          {wt.branch_name}
                        </span>
                        <span className={`px-1.5 py-0.5 rounded-md text-[10px] font-mono shrink-0 ${verifyTone}`}>
                          {formatStateLabel(lang, wt.verify_status || 'pending')}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[10px] text-[var(--text-muted)] truncate">
                        {wt.member} | {wt.task_id}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </section>

        {/* P1 Warnings & Recovery */}
        {p1.length > 0 && (
          <section>
            <button
              type="button"
              aria-expanded={openSections.recovery}
              onClick={() => toggleSection('recovery')}
              className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <span className="inline-flex items-center gap-1.5">
                {openSections.recovery ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                <AlertTriangle className="w-3 h-3 text-[var(--status-warn)]" />
                <span>{tr(lang, 'Warnings & Recovery', '碰撞与恢复提示')}</span>
              </span>
              <span className="font-mono text-[10px]">{p1.length}</span>
            </button>
            {openSections.recovery && (
              <div className="pb-1.5">
                {p1.map((item) => (
                  <div
                    key={item.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => item.task_id && onSelectEntity({ kind: 'task', id: item.task_id, member: item.agent })}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && item.task_id) {
                        e.preventDefault();
                        onSelectEntity({ kind: 'task', id: item.task_id, member: item.agent });
                      }
                    }}
                    className="px-3 py-1.5 hover:bg-[var(--bg-hover)] cursor-pointer flex items-start justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-[10px] text-[var(--status-warn)]">{item.agent}</div>
                      <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2">{item.one_liner}</p>
                    </div>
                    {item.actions?.includes('dismiss') && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDismiss(item);
                        }}
                        className="px-1.5 py-0.5 rounded ghost-btn text-[10px] shrink-0"
                      >
                        {tr(lang, 'Ignore', '忽略')}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Fleet Roster */}
        <section>
          <button
            type="button"
            aria-expanded={openSections.fleet}
            onClick={() => toggleSection('fleet')}
            className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <span className="inline-flex items-center gap-1.5">
              {openSections.fleet ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              <Bot className="w-3 h-3 text-[var(--text-muted)]" />
              <span>{tr(lang, 'Fleet Roster', '实时成员队列')}</span>
            </span>
            <span className="font-mono text-[10px]">{primaryMembers.length}</span>
          </button>
          {openSections.fleet && (
            <div className="pb-2">
              {primaryMembers.map((m) => {
                const info = agentNodeMap.get(m.member.toLowerCase());
                const primaryTask =
                  info?.primaryTaskId ||
                  tasks.find((t) => t.member === m.member && ['running', 'needs_input', 'dispatched'].includes(t.state))?.task_id ||
                  tasks.find((t) => t.member === m.member)?.task_id ||
                  undefined;
                const active = selectedEntity?.kind === 'agent' && selectedEntity.member === m.member;
                return (
                  <button
                    key={m.member}
                    type="button"
                    data-rail-member={m.member}
                    onClick={() =>
                      onSelectEntity({
                        kind: 'agent',
                        id: m.member,
                        member: m.member,
                        taskId: primaryTask,
                      })
                    }
                    className={`w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 border-l-2 transition-colors ${
                      active
                        ? 'border-l-[var(--sky-accent)] bg-[var(--bg-active)]'
                        : 'border-l-transparent hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className={`w-2 h-2 rounded-sm shrink-0 ${memberDotTone(m.state)}`} />
                      <span className="font-medium text-[12px] text-[var(--text-primary)] truncate">
                        {m.name || m.member}
                      </span>
                    </span>
                    <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0">
                      {info && info.activeTasks > 0
                        ? tr(lang, `${info.activeTasks} active`, `${info.activeTasks} 进行中`)
                        : formatStateLabel(lang, m.state || 'idle')}
                    </span>
                  </button>
                );
              })}

              {optionalBridges.length > 0 && (
                <div className="mt-1 border-t border-[var(--border-hairline)]/60 pt-1">
                  <button
                    type="button"
                    aria-expanded={showOptionalBridges}
                    onClick={() => setShowOptionalBridges((v) => !v)}
                    className="w-full px-3 py-1 flex items-center justify-between gap-2 text-[10px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
                  >
                    <span className="inline-flex items-center gap-1">
                      {showOptionalBridges ? <ChevronDown className="w-2.5 h-2.5" /> : <ChevronRight className="w-2.5 h-2.5" />}
                      <span>{tr(lang, `Optional Bridges (${optionalBridges.length})`, `可选桥接 (${optionalBridges.length})`)}</span>
                    </span>
                  </button>
                  {showOptionalBridges && optionalBridges.map((m) => {
                    const active = selectedEntity?.kind === 'agent' && selectedEntity.member === m.member;
                    return (
                      <button
                        key={m.member}
                        type="button"
                        data-rail-member={m.member}
                        onClick={() =>
                          onSelectEntity({
                            kind: 'agent',
                            id: m.member,
                            member: m.member,
                          })
                        }
                        className={`w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 border-l-2 transition-colors opacity-80 ${
                          active
                            ? 'border-l-[var(--sky-accent)] bg-[var(--bg-active)]'
                            : 'border-l-transparent hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <span className={`w-2 h-2 rounded-sm shrink-0 ${memberDotTone(m.state)}`} />
                          <span className="font-medium text-[11px] text-[var(--text-secondary)] truncate">
                            {m.name || m.member}
                          </span>
                        </span>
                        <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0">
                          {formatStateLabel(lang, m.state || 'unconfigured')}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {tasks.length > 0 && (
                <div className="mt-2 pt-1.5 border-t border-[var(--border-hairline)]">
                  <div className="px-3 py-1 text-[10px] font-medium text-[var(--text-muted)]">
                    {tr(lang, 'Recent Tasks', '最近任务')}
                  </div>
                  {tasks.slice(0, 8).map((t) => {
                    const isSelected = selectedTaskId === t.task_id;
                    return (
                      <button
                        key={t.task_id}
                        type="button"
                        data-rail-task={t.task_id}
                        onClick={() => onSelectEntity({ kind: 'task', id: t.task_id, member: t.member })}
                        className={`w-full px-3 py-1.5 text-left border-l-2 transition-colors ${
                          isSelected
                            ? 'border-l-[var(--sky-accent)] bg-[var(--bg-active)]'
                            : 'border-l-transparent hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-medium text-[var(--text-primary)] truncate">
                            {t.title || t.task_id}
                          </span>
                          <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                            {formatRelativeTime(lang, t.updated_at || t.created_at)}
                          </span>
                        </div>
                        <div className="text-[10px] font-mono text-[var(--text-muted)] truncate">
                          {t.member} | {formatStateLabel(lang, t.state)}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}
