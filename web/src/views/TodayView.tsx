import { useState } from 'react';
import { ArrowRight, ArrowRightLeft, Check, ChevronRight, FolderGit2, Sparkles, X } from 'lucide-react';
import { toast } from 'sonner';
import { AnimatedNumber } from '../components/AnimatedNumber';
import { apiPost } from '../lib/api';
import { formatKindLabel, formatRelativeTime, formatStateLabel, Lang, tr, ViewId } from '../lib/i18n';
import type { AttentionItem, HerdRow, ReviewInbox, TaskRow } from '../lib/types';

interface TodayViewProps {
  lang: Lang;
  overview: Record<string, unknown>;
  inbox: ReviewInbox | undefined;
  onRefresh: () => void;
  onOpenTask: (taskId: string) => void;
  onOpenDispatch: () => void;
  onNavigate: (view: ViewId) => void;
}

function agentBadgeTone(member: string): string {
  const m = member.toLowerCase();
  if (m.includes('claude')) return 'bg-[#CC785C]/15 text-[#A8563B] dark:text-[#E59779]';
  if (m.includes('codex')) return 'bg-[#2E7D5B]/15 text-[#246348] dark:text-[#6CC49D]';
  if (m.includes('agy')) return 'bg-[#3B6E8C]/15 text-[#2F5A74] dark:text-[#7EB4D4]';
  if (m.includes('muse')) return 'bg-[#8B6A9C]/15 text-[#6E517D] dark:text-[#BA9ACB]';
  return 'subtle-band text-[var(--text-secondary)]';
}

function statusDotClass(status: string): string {
  if (status === 'working' || status === 'running') return 'bg-[var(--accent-primary)]';
  if (status === 'done' || status === 'completed' || status === 'idle') return 'bg-[var(--status-ok)]';
  if (status === 'needs_you' || status === 'blocked' || status === 'failed') return 'bg-[var(--status-err)]';
  return 'bg-[var(--text-muted)]';
}

export function TodayView({
  lang,
  overview,
  inbox,
  onRefresh,
  onOpenTask,
  onOpenDispatch,
  onNavigate,
}: TodayViewProps) {
  const [busyId, setBusyId] = useState<string | null>(null);

  const glance = (overview.glance as Record<string, unknown> | undefined) || {};
  const herd = (Array.isArray(glance.herd) ? glance.herd : []) as HerdRow[];
  const tasks = (Array.isArray(overview.tasks) ? overview.tasks : []) as TaskRow[];
  const liveTot = ((overview.live_usage as Record<string, unknown> | undefined)?.totals as Record<string, number> | undefined) || {};
  const metrics = (overview.metrics as Record<string, number> | undefined) || {};

  const p0 = inbox?.p0 || [];
  const p1 = inbox?.p1 || [];
  const p2 = inbox?.p2 || [];

  const readyCount = metrics.agents_ready ?? herd.filter((h) => h.status !== 'offline').length;
  const totalCount = metrics.agents_total ?? herd.length;
  const workingCount = metrics.tasks_active ?? herd.filter((h) => h.status === 'working').length;
  const cacheSavedUsd = Number(liveTot.est_cache_savings_usd_7d ?? liveTot.cache_saved_usd_7d ?? 0);
  const hitRate = Number(liveTot.cache_hit_rate_pct || 0);
  const activeWorktrees = Number(metrics.active_worktrees || 0);

  const headline = p0.length > 0
    ? tr(lang, `${p0.length} item${p0.length > 1 ? 's' : ''} waiting for your decision`, `当前有 ${p0.length} 件事等你拍板`)
    : (workingCount > 0
      ? tr(lang, `Running smoothly with ${workingCount} active task${workingCount > 1 ? 's' : ''}`, `一切顺畅，${workingCount} 位助手正在推进工作`)
      : tr(lang, 'All quiet and ready for the next task', '团队当前空闲，随时可以派发新任务'));

  const handleInboxAction = async (item: AttentionItem, action: 'approve' | 'reject' | 'resolve' | 'dismiss' | 'reroute') => {
    setBusyId(item.id);
    try {
      if (action === 'approve' || action === 'reject') {
        const endpoint = action === 'approve' ? '/api/approvals/resume' : '/api/approvals/decide';
        await apiPost(endpoint, { approval_id: item.id, decision: action, decided_by: 'operator' });
        toast.success(action === 'approve' ? tr(lang, 'Approved and resumed', '已批准并继续执行') : tr(lang, 'Rejected', '已拒绝'));
      } else if (action === 'resolve' || action === 'dismiss') {
        const targetId = item.task_id || item.id;
        await apiPost('/api/tasks/resolve', {
          task_id: targetId,
          resolution: action === 'resolve' && item.kind === 'needs_input' ? 'completed' : 'acknowledged',
          note: action === 'resolve' ? 'Take-control completed from Today view' : 'Dismissed from Today view',
        });
        toast.success(action === 'resolve' ? tr(lang, 'Marked done', '已标记接管完成') : tr(lang, 'Dismissed', '已忽略'));
      } else if (action === 'reroute' && item.reroute?.suggested_member && item.task_id) {
        const orig = tasks.find((t) => t.task_id === item.task_id);
        await apiPost('/api/tasks/dispatch', {
          member: item.reroute.suggested_member,
          project_dir: orig?.project_dir,
          title: `${orig?.title || item.task_id}`,
          prompt: orig?.prompt || item.one_liner,
          async: true,
        });
        toast.success(tr(lang, `Sent to ${item.reroute.suggested_member}`, `已转交给空闲助手 ${item.reroute.suggested_member}`));
      }
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-9">
      {/* 1. Editorial Hero Summary — spacious, zero box clutter */}
      <section className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2 max-w-2xl">
          <div className={`inline-flex items-center gap-2 text-xs font-medium ${p0.length > 0 ? 'text-[var(--accent-primary)]' : 'text-[var(--status-ok)]'}`}>
            <span className={`w-2 h-2 rounded-full ${p0.length > 0 ? 'bg-[var(--accent-primary)] animate-pulse' : 'bg-[var(--status-ok)]'}`} />
            {p0.length > 0
              ? tr(lang, 'Needs your sign-off', '需要你确认一下')
              : tr(lang, 'Workspace status', '团队运行概览')}
          </div>
          <h1 className="text-[26px] sm:text-[32px] font-semibold tracking-tight leading-tight text-[var(--text-primary)]">
            {headline}
          </h1>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px] text-[var(--text-muted)] pt-0.5">
            <span>{tr(lang, `${readyCount} of ${totalCount} assistants online`, `${readyCount} / ${totalCount} 位助手在线`)}</span>
            <span>{tr(lang, `${activeWorktrees} isolated git branches`, `${activeWorktrees} 个隔离代码分支`)}</span>
            <span>{tr(lang, `$${cacheSavedUsd.toFixed(2)} saved via prompt cache (7d)`, `近 7 天缓存节省 $${cacheSavedUsd.toFixed(2)}`)}</span>
          </div>
        </div>
        <button
          type="button"
          onClick={onOpenDispatch}
          className="btn-press inline-flex items-center gap-1.5 px-4 py-2 rounded-xl ghost-btn text-[13px] font-medium"
        >
          <Sparkles className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
          {tr(lang, 'Assign new work', '给团队派个活')}
        </button>
      </section>

      {/* 2. Needs Your Decision (visible ONLY when P0 items exist) */}
      {p0.length > 0 && (
        <section className="space-y-3" aria-label="Needs Your Decision">
          <h2 className="text-[13px] font-semibold text-[var(--text-secondary)]">
            {tr(lang, 'Waiting for your decision', '等你拍板')}
          </h2>
          <div className="paper-card rounded-2xl overflow-hidden border-l-4 border-l-[var(--accent-primary)] divide-y divide-[var(--border-hairline)]">
            {p0.map((item) => (
              <div key={`${item.kind}-${item.id}`} className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 sm:gap-4">
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="px-2 py-0.5 rounded-full bg-[var(--status-err-bg)] text-[var(--status-err)] font-medium whitespace-nowrap">
                      {formatKindLabel(lang, item.kind)}
                    </span>
                    <span className="font-medium text-[var(--text-secondary)]">{item.agent}</span>
                    <span className="text-[var(--text-muted)]">{formatRelativeTime(lang, item.wait_ms)}</span>
                  </div>
                  <p className="text-[14px] font-medium text-[var(--text-primary)] leading-snug break-words">
                    {item.one_liner}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {item.kind === 'approval' && (
                    <>
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => handleInboxAction(item, 'approve')}
                        className="btn-press inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl accent-btn text-xs font-medium"
                      >
                        <Check className="w-3.5 h-3.5" />
                        {tr(lang, 'Approve', '批准通过')}
                      </button>
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => handleInboxAction(item, 'reject')}
                        className="btn-press inline-flex items-center gap-1.5 px-3 py-2 rounded-xl ghost-btn text-xs"
                      >
                        <X className="w-3.5 h-3.5" />
                        {tr(lang, 'Reject', '拒绝')}
                      </button>
                    </>
                  )}
                  {item.kind === 'needs_input' && (
                    <button
                      type="button"
                      disabled={busyId === item.id}
                      onClick={() => handleInboxAction(item, 'resolve')}
                      className="btn-press px-3.5 py-2 rounded-xl accent-btn text-xs font-medium"
                    >
                      {tr(lang, 'Done, Continue', '我已处理')}
                    </button>
                  )}
                  {item.task_id && (
                    <button
                      type="button"
                      onClick={() => onOpenTask(item.task_id!)}
                      className="btn-press px-3 py-2 rounded-xl ghost-btn text-xs"
                    >
                      {tr(lang, 'Inspect', '查看详情')}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Optional subtle notice for recovery items (P1) */}
      {p1.length > 0 && (
        <details className="subtle-band rounded-2xl px-5 py-3.5 group">
          <summary className="cursor-pointer list-none flex items-center justify-between text-[13px] text-[var(--text-secondary)]">
            <span>
              {tr(lang, `${p1.length} advisory note(s) available (cooldown resets or file overlaps)`, `另有 ${p1.length} 条轻量提醒（额度冷却恢复或关联文件提示），点击展开`)}
            </span>
            <span className="text-xs text-[var(--text-muted)] group-open:hidden">{tr(lang, 'Show', '展开')}</span>
          </summary>
          <div className="pt-3 space-y-2 divide-y divide-[var(--border-hairline)]">
            {p1.map((item) => (
              <div key={`${item.kind}-${item.id}`} className="pt-2.5 first:pt-0 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <span className="font-medium text-[var(--text-primary)] mr-2">[{item.agent}]</span>
                  <span className="text-[var(--text-secondary)]">{item.one_liner}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {item.reroute?.suggested_member && (
                    <button
                      type="button"
                      disabled={busyId === item.id}
                      onClick={() => handleInboxAction(item, 'reroute')}
                      className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-lg ghost-btn"
                    >
                      <ArrowRightLeft className="w-3 h-3" />
                      {tr(lang, `Send to ${item.reroute.suggested_member}`, `改派给 ${item.reroute.suggested_member}`)}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => handleInboxAction(item, 'dismiss')}
                    className="btn-press px-2.5 py-1 rounded-lg ghost-btn"
                  >
                    {tr(lang, 'Dismiss', '忽略')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </details>
      )}

      {/* 3. Team Live Queue */}
      <section className="space-y-3" aria-label="Team Activity">
        <div className="flex items-center justify-between">
          <h2 className="text-[13px] font-semibold text-[var(--text-secondary)]">
            {tr(lang, 'What everyone is working on', '团队正在做什么')}
          </h2>
          <button
            type="button"
            onClick={() => onNavigate('tasks')}
            className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] inline-flex items-center gap-1 transition-colors"
          >
            {tr(lang, 'View all tasks & flow', '打开完整任务与流程图')}
            <ArrowRight className="w-3 h-3" />
          </button>
        </div>

        <div className="paper-card rounded-2xl divide-y divide-[var(--border-hairline)] overflow-hidden">
          {herd.length === 0 ? (
            <div className="px-6 py-10 text-center text-[13px] text-[var(--text-muted)]">
              {tr(lang, 'No assistant connected yet.', '暂未检测到在线助手')}
            </div>
          ) : herd.map((h) => {
            const pct = Math.min(100, Math.round((h.step_pips.done / Math.max(1, h.step_pips.total)) * 100));
            const initial = (h.name || h.member || 'A').slice(0, 1).toUpperCase();
            return (
              <button
                key={h.member}
                type="button"
                onClick={() => (h.current_task_id ? onOpenTask(h.current_task_id) : onOpenDispatch())}
                className="w-full px-5 py-4 flex items-center justify-between gap-4 text-left hover:bg-[var(--bg-hover)] transition-colors"
              >
                <div className="flex items-center gap-3.5 min-w-0 flex-1">
                  <div className={`w-9 h-9 rounded-xl flex items-center justify-center text-xs font-semibold shrink-0 relative ${agentBadgeTone(h.member)}`}>
                    {initial}
                    <span className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-[var(--bg-surface)] ${statusDotClass(h.status)}`} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[14px] font-medium text-[var(--text-primary)]">{h.name || h.member}</span>
                      <span className={`text-xs px-2 py-0.5 rounded-full whitespace-nowrap ${h.status === 'needs_you' ? 'bg-[var(--status-err-bg)] text-[var(--status-err)] font-medium' : 'subtle-band text-[var(--text-secondary)]'}`}>
                        {formatStateLabel(lang, h.status)}
                      </span>
                      {h.branch && (
                        <span className="font-mono text-[11px] text-[var(--text-muted)] hidden sm:inline">
                          {h.branch}
                        </span>
                      )}
                    </div>
                    <p className="text-[13px] text-[var(--text-secondary)] truncate mt-0.5">{h.one_liner}</p>
                  </div>
                </div>

                <div className="flex items-center gap-4 shrink-0">
                  <div className="hidden sm:flex items-center gap-2.5">
                    <div className="w-24 h-1.5 rounded-sm subtle-band overflow-hidden">
                      <div
                        className={`h-full rounded-sm transition-all ${h.status === 'needs_you' ? 'bg-[var(--status-err)]' : (h.status === 'working' ? 'bg-[var(--accent-primary)]' : 'bg-[var(--status-ok)]')}`}
                        style={{ width: `${Math.max(pct, h.status === 'working' ? 28 : (h.status === 'needs_you' ? 32 : pct))}%` }}
                      />
                    </div>
                    <span className="font-mono text-xs text-[var(--text-muted)] w-8 text-right">
                      {h.step_pips.done}/{h.step_pips.total}
                    </span>
                  </div>
                  <ChevronRight className="w-4 h-4 text-[var(--text-muted)]" />
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* 4. Quiet 3-Card Summary Row */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4" aria-label="Quick Summary">
        <div className="paper-card rounded-2xl p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="text-xs text-[var(--text-muted)]">{tr(lang, '7-Day Cache Savings', '近 7 天缓存已省下')}</div>
            <div className="text-2xl font-semibold text-[var(--status-ok)] tabular mt-1">
              ${cacheSavedUsd.toFixed(2)}
            </div>
            <p className="text-xs text-[var(--text-secondary)] mt-1">
              {tr(lang, `${hitRate.toFixed(1)}% prompt cache hit rate`, `提示词缓存命中率 ${hitRate.toFixed(1)}%`)}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('studio')}
            className="text-xs font-medium text-[var(--accent-primary)] hover:underline inline-flex items-center gap-1 self-start"
          >
            {tr(lang, 'Inspect usage & cost', '查看用量与工具管理')}
            <ArrowRight className="w-3 h-3" />
          </button>
        </div>

        <div className="paper-card rounded-2xl p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="text-xs text-[var(--text-muted)]">{tr(lang, 'Isolated Work Branches', '分支隔离工作区')}</div>
            <div className="text-2xl font-semibold text-[var(--text-primary)] mt-1 flex items-baseline gap-1.5">
              <AnimatedNumber value={activeWorktrees} />
              <span className="text-xs font-normal text-[var(--text-muted)]">{tr(lang, 'active', '个活跃分支')}</span>
            </div>
            <p className="text-xs text-[var(--text-secondary)] mt-1">
              {tr(lang, 'Each agent writes in its own branch before merge.', '各改各的分支，测试通过才合入主干。')}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('code')}
            className="text-xs font-medium text-[var(--accent-primary)] hover:underline inline-flex items-center gap-1 self-start"
          >
            <FolderGit2 className="w-3 h-3" />
            {tr(lang, 'Review branches & code map', '查看分支合入与代码依赖')}
          </button>
        </div>

        <div className="paper-card rounded-2xl p-5 flex flex-col justify-between gap-3">
          <div>
            <div className="text-xs text-[var(--text-muted)]">{tr(lang, 'Recently Finished', '最近安静完工')}</div>
            <div className="mt-2.5 space-y-2">
              {p2.length === 0 ? (
                <div className="text-xs text-[var(--text-muted)]">{tr(lang, 'No finished items in queue yet.', '近期还没有已完工记录')}</div>
              ) : p2.slice(0, 2).map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => d.task_id && onOpenTask(d.task_id)}
                  className="w-full text-left flex items-center justify-between gap-2 text-xs hover:text-[var(--accent-primary)] transition-colors"
                >
                  <span className="truncate text-[var(--text-primary)]">{d.one_liner}</span>
                  <span className="text-[var(--text-muted)] shrink-0">{d.agent}</span>
                </button>
              ))}
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('tasks')}
            className="text-xs font-medium text-[var(--accent-primary)] hover:underline inline-flex items-center gap-1 self-start"
          >
            {tr(lang, 'Open task list', '查看全部任务记录')}
            <ArrowRight className="w-3 h-3" />
          </button>
        </div>
      </section>
    </div>
  );
}
