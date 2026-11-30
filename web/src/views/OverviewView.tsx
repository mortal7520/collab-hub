import { lazy, Suspense, useMemo, useState } from 'react';
import { ArrowRightLeft, Check, Eye, ShieldAlert, X } from 'lucide-react';
import { toast } from 'sonner';
import { AnimatedNumber } from '../components/AnimatedNumber';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';
import type { AttentionItem, HerdRow, ReviewInbox, TaskRow } from '../lib/types';
import { GenerativeCard } from '../viz/GenerativeCard';

const InfographicCard = lazy(() => import('../viz/InfographicCard'));
const EChartsPanel = lazy(() => import('../viz/EChartsPanel'));

interface OverviewViewProps {
  lang: Lang;
  theme: 'dark' | 'light';
  overview: Record<string, unknown>;
  inbox: ReviewInbox | undefined;
  onRefresh: () => void;
  onOpenTask: (taskId: string) => void;
  onOpenDispatch: () => void;
}

export function OverviewView({ lang, theme, overview, inbox, onRefresh, onOpenTask, onOpenDispatch }: OverviewViewProps) {
  const [bucket, setBucket] = useState<'p0' | 'p1' | 'p2'>('p0');
  const [busyId, setBusyId] = useState<string | null>(null);

  const glance = (overview.glance as Record<string, unknown> | undefined) || {};
  const herd = (Array.isArray(glance.herd) ? glance.herd : []) as HerdRow[];
  const tasks = (Array.isArray(overview.tasks) ? overview.tasks : []) as TaskRow[];
  const liveTot = ((overview.live_usage as Record<string, unknown> | undefined)?.totals as Record<string, number> | undefined) || {};
  const metrics = (overview.metrics as Record<string, number> | undefined) || {};

  const activeList = useMemo(() => {
    if (!inbox) return [] as AttentionItem[];
    return bucket === 'p0' ? inbox.p0 : (bucket === 'p1' ? inbox.p1 : inbox.p2);
  }, [inbox, bucket]);

  const ganttOption = useMemo(() => {
    const recent = [...tasks].slice(0, 8).reverse();
    const names = recent.map((t) => `[${t.member}] ${(t.title || t.task_id).slice(0, 26)}`);
    const seriesData = recent.map((t, idx) => {
      const start = Date.parse(t.created_at) || Date.now() - 60000;
      const end = Date.parse(t.completed_at || t.updated_at) || Date.now();
      const color =
        t.state === 'completed'
          ? '#10b981'
          : ['failed', 'needs_input', 'stalled', 'uncertain'].includes(t.state)
            ? '#ef4444'
            : '#f59e0b';
      return {
        value: [idx, start, Math.max(end, start + 15000)],
        taskId: t.task_id,
        itemStyle: { color, borderRadius: 4 },
      };
    });
    return {
      grid: { top: 18, right: 20, bottom: 24, left: 12, containLabel: true },
      xAxis: { type: 'time', splitLine: { show: false }, axisLabel: { fontSize: 10 } },
      yAxis: { type: 'category', data: names, axisLabel: { fontSize: 11 } },
      series: [
        {
          type: 'custom',
          renderItem: (_params: unknown, api: {
            value: (i: number) => number;
            coord: (p: number[]) => number[];
            size: (p: number[]) => number[];
            style: () => Record<string, unknown>;
          }) => {
            const yIndex = api.value(0);
            const startCoord = api.coord([api.value(1), yIndex]);
            const endCoord = api.coord([api.value(2), yIndex]);
            const height = api.size([0, 1])[1] * 0.52;
            return {
              type: 'rect',
              shape: {
                x: startCoord[0],
                y: startCoord[1] - height / 2,
                width: Math.max(8, endCoord[0] - startCoord[0]),
                height,
                r: 4,
              },
              style: api.style(),
            };
          },
          encode: { x: [1, 2], y: 0 },
          data: seriesData,
        },
      ],
    };
  }, [tasks]);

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
          note: action === 'resolve' ? 'Take-control completed from Review Inbox' : 'Dismissed from Review Inbox',
        });
        toast.success(action === 'resolve' ? tr(lang, 'Take-control marked done', '已标记接管完成') : tr(lang, 'Dismissed', '已忽略'));
      } else if (action === 'reroute' && item.reroute?.suggested_member && item.task_id) {
        const orig = tasks.find((t) => t.task_id === item.task_id);
        await apiPost('/api/tasks/dispatch', {
          member: item.reroute.suggested_member,
          project_dir: orig?.project_dir,
          title: `[Reroute] ${orig?.title || item.task_id}`,
          prompt: orig?.prompt || item.one_liner,
          async: true,
        });
        toast.success(tr(lang, `Rerouted to ${item.reroute.suggested_member}`, `已转派给空闲通道 ${item.reroute.suggested_member}`));
      }
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusyId(null);
    }
  };

  const infoItems = inbox?.infographic_summary?.items || [
    { label: 'Agents Ready', value: `${metrics.agents_ready || 0}/${metrics.agents_total || 0}`, desc: 'Online fleet channels' },
    { label: 'Active Tasks', value: String(metrics.tasks_active || 0), desc: 'Currently running' },
    { label: 'Cache Hit', value: `${Number(liveTot.cache_hit_rate_pct || 0).toFixed(1)}%`, desc: 'Prompt cache efficiency' },
    { label: '7d Cost', value: `$${Number(liveTot.est_cost_usd_7d || 0).toFixed(2)}`, desc: 'Net API spend' },
  ];

  return (
    <div className="space-y-5">
      {/* 1. Asynchronous P0/P1/P2 Review Inbox */}
      <section className="surface-panel rounded-xl p-4 space-y-3" aria-label="Asynchronous Review Inbox">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-[var(--status-warn)]" />
            <h2 className="text-sm font-semibold">{tr(lang, 'Asynchronous Review Inbox', '异步分级审核收件箱')}</h2>
            <span className="text-[11px] text-[var(--text-muted)]">
              {tr(lang, 'Only real blockers land in P0; low-noise completions stay quiet in P2.', '只把真正等你拍板的放进 P0，常规完工安静沉淀在 P2。')}
            </span>
          </div>
          <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-xs">
            {([
              { id: 'p0', label: tr(lang, `P0 Blocking (${inbox?.counts.p0 ?? 0})`, `P0 阻塞 (${inbox?.counts.p0 ?? 0})`) },
              { id: 'p1', label: tr(lang, `P1 Recovery (${inbox?.counts.p1 ?? 0})`, `P1 待恢复 (${inbox?.counts.p1 ?? 0})`) },
              { id: 'p2', label: tr(lang, `P2 Quiet (${inbox?.counts.p2 ?? 0})`, `P2 已完工 (${inbox?.counts.p2 ?? 0})`) },
            ] as const).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setBucket(tab.id)}
                className={`btn-press px-2.5 py-1 rounded-md text-[11px] font-medium ${
                  bucket === tab.id
                    ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {activeList.length === 0 ? (
          <div className="py-5 text-center text-xs text-[var(--text-muted)] rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
            {tr(lang, 'Zero items waiting in this priority tier.', '当前分级下没有待处理事项。')}
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)] rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
            {activeList.map((item) => (
              <div key={`${item.kind}-${item.id}`} className="table-row-hover px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                  <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${
                    bucket === 'p0'
                      ? 'bg-red-500/15 text-[var(--status-err)]'
                      : bucket === 'p1'
                        ? 'bg-amber-500/15 text-[var(--status-warn)]'
                        : 'bg-emerald-500/15 text-[var(--status-ok)]'
                  }`}>
                    {item.kind}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--text-secondary)] shrink-0">[{item.agent}]</span>
                  <button
                    type="button"
                    onClick={() => item.task_id && onOpenTask(item.task_id)}
                    className="text-left text-[var(--text-primary)] hover:underline truncate"
                  >
                    {item.one_liner}
                  </button>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {item.kind === 'approval' && (
                    <>
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => handleInboxAction(item, 'approve')}
                        className="btn-press flex items-center gap-1 px-2 py-1 rounded bg-emerald-600 text-white text-[11px]"
                      >
                        <Check className="w-3 h-3" />{tr(lang, 'Approve', '批准')}
                      </button>
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => handleInboxAction(item, 'reject')}
                        className="btn-press flex items-center gap-1 px-2 py-1 rounded border border-[var(--border-strong)] text-[11px] hover:bg-red-500/15"
                      >
                        <X className="w-3 h-3" />{tr(lang, 'Reject', '拒绝')}
                      </button>
                    </>
                  )}
                  {item.kind === 'needs_input' && (
                    <button
                      type="button"
                      disabled={busyId === item.id}
                      onClick={() => handleInboxAction(item, 'resolve')}
                      className="btn-press px-2 py-1 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] text-[11px] font-medium"
                    >
                      {tr(lang, 'Take Control Done', '接管完成')}
                    </button>
                  )}
                  {(item.kind === 'cooldown_ready' || item.kind === 'failed_task' || item.kind === 'stalled_task') && (
                    <>
                      {item.reroute?.suggested_member && (
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => handleInboxAction(item, 'reroute')}
                          className="btn-press flex items-center gap-1 px-2 py-1 rounded border border-[var(--border-strong)] text-[11px] hover:bg-[var(--bg-hover)]"
                        >
                          <ArrowRightLeft className="w-3 h-3" />
                          {tr(lang, `Reroute -> ${item.reroute.suggested_member}`, `转派 ${item.reroute.suggested_member}`)}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => handleInboxAction(item, 'dismiss')}
                        className="btn-press px-2 py-1 rounded border border-[var(--border-hairline)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      >
                        {tr(lang, 'Dismiss', '忽略')}
                      </button>
                    </>
                  )}
                  {item.task_id && (
                    <button
                      type="button"
                      onClick={() => onOpenTask(item.task_id!)}
                      className="btn-press flex items-center gap-1 px-2 py-1 rounded border border-[var(--border-hairline)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Eye className="w-3 h-3" />{tr(lang, 'Inspect', '详情')}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 2. 4 KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="surface-panel rounded-xl p-3.5">
          <div className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Agents Ready', '在线 / 总 Agent')}</div>
          <div className="text-xl font-semibold mt-1">
            <AnimatedNumber value={metrics.agents_ready || herd.filter((h) => h.status !== 'offline').length} />
            <span className="text-sm text-[var(--text-muted)]"> / {metrics.agents_total || herd.length}</span>
          </div>
        </div>
        <div className="surface-panel rounded-xl p-3.5">
          <div className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Active / Queued', '运行中任务')}</div>
          <div className="text-xl font-semibold mt-1"><AnimatedNumber value={metrics.tasks_active || 0} /></div>
        </div>
        <div className="surface-panel rounded-xl p-3.5">
          <div className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Cache Savings (7d)', '7天缓存省下')}</div>
          <div className="text-xl font-semibold mt-1 text-[var(--status-ok)] tabular">
            ${Number(liveTot.est_cache_savings_usd_7d ?? liveTot.cache_saved_usd_7d ?? 0).toFixed(2)}
          </div>
        </div>
        <div className="surface-panel rounded-xl p-3.5 flex items-center justify-between">
          <div>
            <div className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Worktree Branches', '隔离工作树')}</div>
            <div className="text-xl font-semibold mt-1"><AnimatedNumber value={metrics.active_worktrees || 0} /></div>
          </div>
          <button
            type="button"
            onClick={onOpenDispatch}
            className="btn-press px-2.5 py-1 rounded-md border border-[var(--border-strong)] text-xs hover:bg-[var(--bg-hover)]"
          >
            {tr(lang, '+ Task', '+ 新任务')}
          </button>
        </div>
      </div>

      {/* 3. Agent Herd + AntV Infographic Brief */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-5 surface-panel rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold">{tr(lang, 'Agent Herd Status', 'Agent 实时队列')}</h3>
            <span className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Click a row to open drawer', '点一行直接查看或纠偏')}</span>
          </div>
          <div className="divide-y divide-[var(--border-hairline)]">
            {herd.map((h) => (
              <button
                key={h.member}
                type="button"
                onClick={() => h.current_task_id && onOpenTask(h.current_task_id)}
                className="w-full py-2 px-1 flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-hover)] rounded transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-xs">
                    <span className={`w-2 h-2 rounded-full shrink-0 ${
                      h.status_color === 'red'
                        ? 'bg-[var(--status-err)]'
                        : h.status_color === 'amber'
                          ? 'bg-[var(--status-warn)]'
                          : h.status_color === 'green'
                            ? 'bg-[var(--status-ok)]'
                            : 'bg-[var(--text-muted)]'
                    }`} />
                    <span className="font-medium truncate">{h.name}</span>
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">{h.status}</span>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)] truncate pl-4 mt-0.5">{h.one_liner}</div>
                </div>
                <div className="flex items-center gap-1 shrink-0" title={`${h.step_pips.done}/${h.step_pips.total}`}>
                  {Array.from({ length: 5 }).map((_, pi) => {
                    const filled = pi < Math.round((h.step_pips.done / Math.max(1, h.step_pips.total)) * 5);
                    return (
                      <span
                        key={pi}
                        className={`w-2.5 h-1.5 rounded-sm ${filled ? 'bg-[var(--status-ok)]' : 'bg-[var(--bg-elevated)]'}`}
                      />
                    );
                  })}
                </div>
              </button>
            ))}
          </div>
        </div>

        <div className="xl:col-span-7">
          <ErrorBoundary fallbackLabel="AntV Infographic">
            <Suspense fallback={<PanelSkeleton height="280px" />}>
              <InfographicCard
                title={inbox?.infographic_summary?.title || tr(lang, 'CollabHub Fleet Summary', '协同状态图解')}
                desc={inbox?.infographic_summary?.desc || ''}
                items={infoItems}
                theme={theme}
                lang={lang}
              />
            </Suspense>
          </ErrorBoundary>
        </div>
      </div>

      {/* 4. ECharts Parallel Gantt Timeline + Declarative Card */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-8 surface-panel rounded-xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold">{tr(lang, 'Parallel Execution Gantt (ECharts)', '多 Agent 并行耗时甘特图')}</h3>
            <span className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Click bar to inspect task drawer', '点击进度条直接展开任务抽屉')}</span>
          </div>
          <ErrorBoundary fallbackLabel="ECharts Gantt">
            <Suspense fallback={<PanelSkeleton height="240px" />}>
              <EChartsPanel
                option={ganttOption}
                theme={theme}
                height="240px"
                onPointClick={(p) => {
                  const tid = (p as { data?: { taskId?: string } })?.data?.taskId;
                  if (tid) onOpenTask(tid);
                }}
              />
            </Suspense>
          </ErrorBoundary>
        </div>

        <div className="xl:col-span-4">
          <GenerativeCard
            spec={{
              type: 'checklist',
              title: tr(lang, 'Collaboration Guardrails Active', '协同防翻车护栏状态'),
              subtitle: tr(lang, 'Declarative live safety checklist', '声明式结构化状态卡'),
              items: [
                { label: tr(lang, 'Typed Handoff Schema Check', '跨 Agent 交接契约校验'), done: true, owner: 'v4-core' },
                { label: tr(lang, 'Worktree Isolated Test Ports', '多分支隔离测试端口'), done: true, owner: '15k-29k' },
                { label: tr(lang, 'Mid-Flight Steering Queue', '运行中递纸条纠偏通道'), done: true, owner: '/steer' },
                { label: tr(lang, 'Zero-Secret Public Boundary', '公开仓库隐私脱敏检查'), done: true, owner: 'strict' },
              ],
            }}
          />
        </div>
      </div>
    </div>
  );
}
