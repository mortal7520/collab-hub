import { useQuery } from '@tanstack/react-query';
import { Activity, Cpu, Flame, ShieldAlert } from 'lucide-react';
import { apiGet } from '../lib/api';
import { Lang, tr } from '../lib/i18n';
import type { V5TopologyPayload } from '../lib/types';

interface TelemetryStripProps {
  lang: Lang;
  overview: Record<string, unknown>;
  topology: V5TopologyPayload | undefined;
}

export function TelemetryStrip({ lang, overview, topology }: TelemetryStripProps) {
  const mcpBudgetQuery = useQuery({
    queryKey: ['v4-mcp-budget'],
    queryFn: () =>
      apiGet<{
        total_active_tools?: number;
        option_paralysis_threshold?: number;
        option_paralysis_warning?: boolean;
      }>('/api/v4/mcp/token-budget'),
    staleTime: 60000,
    retry: false,
  });

  const lu = (overview.live_usage as { totals?: { cache_hit_rate_pct?: number; est_cost_usd_today?: number; est_cache_savings_usd_7d?: number } } | undefined)?.totals;
  const cacheHit = typeof lu?.cache_hit_rate_pct === 'number' ? `${lu.cache_hit_rate_pct.toFixed(1)}%` : '--';
  const saved7d = typeof lu?.est_cache_savings_usd_7d === 'number'
    ? tr(lang, `$${lu.est_cache_savings_usd_7d.toFixed(0)} saved`, `省 $${lu.est_cache_savings_usd_7d.toFixed(0)}`)
    : '';
  const spendToday = typeof lu?.est_cost_usd_today === 'number' ? `$${lu.est_cost_usd_today.toFixed(2)}` : '--';

  const mcpBudget = mcpBudgetQuery.data ?? (overview.mcp_token_budget as {
    total_active_tools?: number;
    option_paralysis_threshold?: number;
    option_paralysis_warning?: boolean;
  } | undefined);
  const mcpActive = typeof mcpBudget?.total_active_tools === 'number' ? mcpBudget.total_active_tools : null;
  const mcpThreshold = typeof mcpBudget?.option_paralysis_threshold === 'number' ? mcpBudget.option_paralysis_threshold : 30;
  const mcpOver = Boolean(mcpBudget?.option_paralysis_warning) || (mcpActive !== null && mcpActive > mcpThreshold);

  const taskNodes = (topology?.nodes || []).filter((n) => n.kind === 'task');
  let stepsDone = 0;
  let stepsTotal = 0;
  let stepErrors = 0;
  for (const tn of taskNodes) {
    stepsDone += Number(tn.meta?.steps_done || 0);
    stepsTotal += Number(tn.meta?.steps_total || 0);
    stepErrors += Number(tn.meta?.steps_errors || 0);
  }

  const approvalsArr = Array.isArray(overview.approvals) ? overview.approvals : [];
  const pendingBrakes = typeof (overview.approvals as { pending?: number } | undefined)?.pending === 'number'
    ? Number((overview.approvals as { pending?: number }).pending)
    : approvalsArr.length;

  return (
    <div
      data-testid="telemetry-strip"
      className="h-7 px-3 hairline-b bg-[var(--bg-solid)] flex items-center justify-between gap-3 overflow-x-auto text-[11px] font-mono shrink-0"
    >
      <div className="flex items-center gap-3 shrink-0">
        <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
          <Activity className="w-3 h-3 text-[var(--status-ok)]" />
          <span className="text-[var(--text-muted)] font-sans">{tr(lang, 'Cache', '缓存命中')}</span>
          <span className="font-semibold text-[var(--text-primary)]">{cacheHit}</span>
          {saved7d && <span className="text-[10px] text-[var(--text-muted)]">({saved7d})</span>}
        </span>

        <span className="text-[var(--border-strong)]">|</span>

        <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
          <ShieldAlert className={`w-3 h-3 ${pendingBrakes > 0 ? 'text-[var(--status-warn)]' : 'text-[var(--status-ok)]'}`} />
          <span className="text-[var(--text-muted)] font-sans">{tr(lang, 'Brakes', '闸门拦截')}</span>
          <span className="font-semibold text-[var(--text-primary)]">{pendingBrakes}</span>
        </span>

        <span className="text-[var(--border-strong)]">|</span>

        <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
          <Flame className="w-3 h-3 text-[var(--sky-accent)]" />
          <span className="text-[var(--text-muted)] font-sans">{tr(lang, 'Steps / Burn', '真实步骤 / 花费')}</span>
          <span className="font-semibold text-[var(--text-primary)]">
            {stepsDone}/{stepsTotal}
            {stepErrors > 0 ? tr(lang, ` (${stepErrors} err)`, ` (${stepErrors} 错)`) : ''}
          </span>
          <span className="text-[var(--text-muted)]">/ {spendToday}</span>
        </span>
      </div>

      <div className="hidden sm:flex items-center gap-2 shrink-0">
        <span className="inline-flex items-center gap-1.5">
          <Cpu className={`w-3 h-3 ${mcpOver ? 'text-[var(--status-warn)]' : 'text-[var(--text-muted)]'}`} />
          <span className="text-[var(--text-muted)] font-sans">{tr(lang, 'MCP Tools', 'MCP 工具预算')}</span>
          <span className={`font-semibold ${mcpOver ? 'text-[var(--status-warn)]' : 'text-[var(--text-primary)]'}`}>
            {mcpActive !== null ? `${mcpActive}/${mcpThreshold}` : tr(lang, 'ok', '正常')}
          </span>
        </span>
      </div>
    </div>
  );
}
