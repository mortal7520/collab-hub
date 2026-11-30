import { lazy, Suspense, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { toast } from 'sonner';
import { DetailDrawer } from '../components/DetailDrawer';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiGet, apiPost, isStaticDemoMode } from '../lib/api';
import { Lang, tr } from '../lib/i18n';

const EChartsPanel = lazy(() => import('../viz/EChartsPanel'));

interface AnalyticsViewProps {
  lang: Lang;
  theme: 'dark' | 'light';
  overview: Record<string, unknown>;
  projectDir: string;
}

export function AnalyticsView({ lang, theme, overview, projectDir }: AnalyticsViewProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [batchId, setBatchId] = useState('');
  const [maxTokens, setMaxTokens] = useState('400000');
  const [maxUsd, setMaxUsd] = useState('12');

  const budgetsQuery = useQuery({
    queryKey: ['v4-batch-budgets'],
    queryFn: () => apiGet<{ budgets: Array<{ batch_id: string; spent_tokens: number; max_tokens: number; spent_cost_usd: number; max_cost_usd: number; status: string; paused_reason?: string }> }>('/api/v4/batch-budgets'),
  });

  const liveUsage = (overview.live_usage as Record<string, unknown> | undefined) || {};
  const totals = (liveUsage.totals as Record<string, number> | undefined) || {};
  const rawClients = (
    Array.isArray(liveUsage.clients)
      ? liveUsage.clients
      : (Array.isArray(liveUsage.agents) ? liveUsage.agents : [])
  ) as Array<Record<string, unknown>>;
  const clients = rawClients.map((c, idx) => ({
    client: String(c.client || c.name || c.agent_id || `agent-${idx}`),
    tokens_7d: Number(c.tokens_7d ?? c.total_7d_tokens ?? 0),
    cost_usd_7d: Number(c.cost_usd_7d ?? c.est_cost_usd_7d ?? 0),
  }));

  const rawAgents = (overview.telemetry as Record<string, unknown> | undefined)?.agents;
  const agentList: Array<{ member: string; total_tokens: number; success_rate: number | null }> = Array.isArray(rawAgents)
    ? rawAgents.map((a) => ({
        member: String((a as Record<string, unknown>).member || 'agent'),
        total_tokens: Number((a as Record<string, unknown>).total_tokens || 0),
        success_rate: (a as { success_rate?: number | null }).success_rate ?? null,
      }))
    : (rawAgents && typeof rawAgents === 'object'
      ? Object.entries(rawAgents as Record<string, Record<string, unknown>>).map(([member, stats]) => ({
          member,
          total_tokens: Number(stats?.total_tokens || 0),
          success_rate: (stats?.success_rate as number | null | undefined) ?? null,
        }))
      : []);

  const sankeyOption = useMemo(() => {
    const reserved = new Set(['CollabHub Router', 'Cache Hit Tokens', 'Uncached Billed Tokens']);
    const seen = new Set<string>();
    const normalizedClients: Array<{ client: string; tokens_7d: number }> = [];
    for (const c of clients) {
      if (!(c.tokens_7d > 0)) continue;
      let label = c.client.trim() || 'agent';
      if (reserved.has(label)) label = `${label} (client)`;
      if (seen.has(label)) continue;
      seen.add(label);
      normalizedClients.push({ client: label, tokens_7d: Math.round(c.tokens_7d) });
    }
    const totalInTokens = normalizedClients.reduce((acc, c) => acc + c.tokens_7d, 0);
    if (totalInTokens <= 0) {
      return {
        graphic: [{
          type: 'text',
          left: 'center',
          top: 'middle',
          style: {
            text: tr(lang, 'No 7d token flow recorded yet', '暂无近 7 日 Token 流量记录'),
            fill: '#71717a',
            fontSize: 12,
          },
        }],
        series: [],
      };
    }

    const rawCached = Number(totals.cached_tokens || 0);
    const hitPct = Number(totals.cache_hit_rate_pct || 0);
    const derivedCached = rawCached > 0
      ? Math.round(rawCached)
      : Math.round(totalInTokens * Math.max(0, Math.min(100, hitPct)) / 100);
    const cachedTok = Math.min(totalInTokens, Math.max(0, derivedCached));
    const uncachedTok = Math.max(0, totalInTokens - cachedTok);
    const outcomeNodes: Array<{ name: string }> = [];
    if (cachedTok > 0) outcomeNodes.push({ name: 'Cache Hit Tokens' });
    if (uncachedTok > 0) outcomeNodes.push({ name: 'Uncached Billed Tokens' });
    if (outcomeNodes.length === 0) outcomeNodes.push({ name: 'Uncached Billed Tokens' });

    const allNodes = [
      ...normalizedClients.map((c) => ({ name: c.client })),
      { name: 'CollabHub Router' },
      ...outcomeNodes,
    ];
    const links = [
      ...normalizedClients.map((c) => ({
        source: c.client,
        target: 'CollabHub Router',
        value: c.tokens_7d,
      })),
      ...(cachedTok > 0 ? [{ source: 'CollabHub Router', target: 'Cache Hit Tokens', value: cachedTok }] : []),
      ...(uncachedTok > 0 ? [{ source: 'CollabHub Router', target: 'Uncached Billed Tokens', value: uncachedTok }] : []),
    ];
    return {
      tooltip: {
        trigger: 'item',
        formatter: (p: { name?: string; value?: number; data?: { source?: string; target?: string; value?: number } }) => {
          const v = Number(p?.data?.value ?? p?.value ?? 0);
          const fmt = v >= 1_000_000 ? `${(v / 1_000_000).toFixed(2)}M tok` : `${Math.round(v / 1000)}K tok`;
          return p?.data?.source ? `${p.data.source} -> ${p.data.target}: ${fmt}` : `${p?.name || ''}: ${fmt}`;
        },
      },
      series: [{
        type: 'sankey',
        left: 16,
        right: 145,
        top: 16,
        bottom: 16,
        nodeWidth: 14,
        nodeGap: 14,
        data: allNodes,
        links,
        lineStyle: { color: 'gradient', curveness: 0.45, opacity: 0.45 },
        label: { color: theme === 'dark' ? '#e4e4e7' : '#18181b', fontSize: 11 },
      }],
    };
  }, [clients, totals, theme, lang]);

  const heatmapOption = useMemo(() => {
    const today = new Date();
    const taskList = (Array.isArray(overview.tasks) ? overview.tasks : []) as Array<{ created_at?: string; updated_at?: string }>;
    const countByDay = new Map<string, number>();
    for (const t of taskList) {
      const ds = String(t.updated_at || t.created_at || '').slice(0, 10);
      if (ds) countByDay.set(ds, (countByDay.get(ds) || 0) + 1);
    }
    const demo = isStaticDemoMode();
    const days: Array<[string, number]> = [];
    let maxVal = 4;
    for (let i = 27; i >= 0; i -= 1) {
      const d = new Date(today.getTime() - i * 86400000);
      const ds = d.toISOString().slice(0, 10);
      const val = countByDay.has(ds)
        ? countByDay.get(ds)!
        : (demo ? Math.round(2 + ((i * 7 + metricsHash(ds)) % 14)) : 0);
      if (val > maxVal) maxVal = val;
      days.push([ds, val]);
    }
    const minD = days[0][0];
    const maxD = days[days.length - 1][0];
    return {
      visualMap: {
        min: 0,
        max: maxVal,
        show: false,
        inRange: { color: theme === 'dark' ? ['#18181c', '#065f46', '#10b981'] : ['#f4f4f5', '#6ee7b7', '#059669'] },
      },
      calendar: {
        top: 28,
        left: 24,
        right: 20,
        bottom: 14,
        range: [minD, maxD],
        cellSize: ['auto', 20],
        splitLine: { lineStyle: { color: theme === 'dark' ? '#27272a' : '#e4e4e7' } },
        itemStyle: { borderWidth: 2, borderColor: theme === 'dark' ? '#111114' : '#ffffff' },
        yearLabel: { show: false },
        dayLabel: { color: '#71717a', fontSize: 10 },
        monthLabel: { color: '#71717a', fontSize: 10 },
      },
      series: [{ type: 'heatmap', coordinateSystem: 'calendar', data: days }],
    };
  }, [overview.tasks, theme]);

  const barOption = useMemo(() => {
    const rows = agentList.length > 0 ? agentList : [{ member: 'idle', total_tokens: 0, success_rate: 100 }];
    return {
      grid: { top: 20, right: 16, bottom: 26, left: 48 },
      xAxis: { type: 'category', data: rows.map((a) => a.member) },
      yAxis: { type: 'value', max: 100, splitLine: { lineStyle: { color: theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(9,9,11,0.07)' } } },
      series: [{
        name: 'Success Rate %',
        type: 'bar',
        barWidth: 26,
        data: rows.map((a) => {
          const sr = a.success_rate;
          if (sr === null || sr === undefined) return 100;
          return sr <= 1 ? Number((sr * 100).toFixed(1)) : Number(sr);
        }),
        itemStyle: { color: '#10b981', borderRadius: [4, 4, 0, 0] },
      }],
    };
  }, [agentList, theme]);

  const saveBudget = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!batchId.trim()) return;
    try {
      await apiPost('/api/v4/batch-budgets', {
        batch_id: batchId.trim(),
        project_dir: projectDir || undefined,
        max_tokens: Number(maxTokens) || undefined,
        max_cost_usd: Number(maxUsd) || undefined,
      });
      toast.success(tr(lang, 'Batch budget saved', '单批预算熔断规则已保存'));
      setDrawerOpen(false);
      budgetsQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-7 surface-panel rounded-xl p-4 space-y-2">
          <h2 className="text-xs font-semibold">{tr(lang, 'Token & Cache Flow Sankey (Apache ECharts)', 'Token 流向与缓存节省桑基图')}</h2>
          <ErrorBoundary fallbackLabel="ECharts Sankey">
            <Suspense fallback={<PanelSkeleton height="260px" />}>
              <EChartsPanel option={sankeyOption} theme={theme} height="260px" />
            </Suspense>
          </ErrorBoundary>
        </div>

        <div className="xl:col-span-5 surface-panel rounded-xl p-4 space-y-2">
          <h2 className="text-xs font-semibold">{tr(lang, 'Agent Completion Reliability (%)', '各通道真实任务成功率对比')}</h2>
          <ErrorBoundary fallbackLabel="ECharts Bar">
            <Suspense fallback={<PanelSkeleton height="260px" />}>
              <EChartsPanel option={barOption} theme={theme} height="260px" />
            </Suspense>
          </ErrorBoundary>
        </div>
      </div>

      <div className="surface-panel rounded-xl p-4 space-y-2">
        <h2 className="text-xs font-semibold">{tr(lang, '4-Week Collaboration Activity Heatmap', '近 4 周协作活跃日历热力图')}</h2>
        <ErrorBoundary fallbackLabel="ECharts Heatmap">
          <Suspense fallback={<PanelSkeleton height="190px" />}>
            <EChartsPanel option={heatmapOption} theme={theme} height="190px" />
          </Suspense>
        </ErrorBoundary>
      </div>

      <div className="surface-panel rounded-xl p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-xs font-semibold">{tr(lang, 'Per-Batch Cost Circuit Breakers', '单批任务成本硬熔断')}</h3>
            <p className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Auto-pauses downstream spawns when a loop crosses token or USD limits.', '死循环烧超配额时自动冻结下游派发。')}</p>
          </div>
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="btn-press flex items-center gap-1 px-2.5 py-1 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] text-xs font-medium"
          >
            <Plus className="w-3.5 h-3.5" />{tr(lang, 'Set Batch Cap', '设置批次上限')}
          </button>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
          {(budgetsQuery.data?.budgets || []).map((b) => (
            <div key={b.batch_id} className="p-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] flex items-center justify-between">
              <div>
                <div className="font-mono text-[11px] font-medium">{b.batch_id}</div>
                <div className="text-[11px] text-[var(--text-muted)] tabular mt-0.5">
                  {Number(b.spent_tokens || 0).toLocaleString()} / {b.max_tokens ? Number(b.max_tokens).toLocaleString() : 'unlimited'} tok | ${Number(b.spent_cost_usd || 0).toFixed(2)}
                </div>
              </div>
              <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${
                b.status === 'paused_budget' ? 'bg-red-500/15 text-[var(--status-err)]' : (b.status === 'warning_80' ? 'bg-amber-500/15 text-[var(--status-warn)]' : 'bg-emerald-500/15 text-[var(--status-ok)]')
              }`}>
                {b.status}
              </span>
            </div>
          ))}
        </div>
      </div>

      <DetailDrawer open={drawerOpen} title={tr(lang, 'Set Batch Budget Cap', '设置单批成本上限')} onClose={() => setDrawerOpen(false)}>
        <form onSubmit={saveBudget} className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span>Batch ID</span>
            <input value={batchId} onChange={(e) => setBatchId(e.target.value)} placeholder="batch-v4-sprint" className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <label className="block space-y-1">
            <span>{tr(lang, 'Max Tokens', 'Token 硬上限')}</span>
            <input value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <label className="block space-y-1">
            <span>{tr(lang, 'Max Cost USD', '费用上限 ($)')}</span>
            <input value={maxUsd} onChange={(e) => setMaxUsd(e.target.value)} className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <button type="submit" className="btn-press w-full py-2 rounded-md font-medium bg-[var(--accent-primary)] text-[var(--accent-primary-fg)]">
            {tr(lang, 'Save Guardrail', '保存上限')}
          </button>
        </form>
      </DetailDrawer>
    </div>
  );
}

function metricsHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}
