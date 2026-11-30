import { lazy, Suspense, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Plus, RefreshCw, Search } from 'lucide-react';
import { toast } from 'sonner';
import { DetailDrawer } from '../components/DetailDrawer';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiGet, apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';

const EChartsPanel = lazy(() => import('../viz/EChartsPanel'));

interface McpHubViewProps {
  lang: Lang;
  theme: 'dark' | 'light';
}

export function McpHubView({ lang, theme }: McpHubViewProps) {
  const [searchTool, setSearchTool] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [srvId, setSrvId] = useState('');
  const [srvCmd, setSrvCmd] = useState('');

  const hubQuery = useQuery({
    queryKey: ['mcp-hub'],
    queryFn: () => apiGet<{ servers: Array<{ id: string; name?: string; transport: string; enabled: boolean; status: string; tools_count?: number; client_presence?: Record<string, string> }> }>('/api/mcp-hub'),
  });
  const tokenBudgetQuery = useQuery({
    queryKey: ['v4-mcp-budget'],
    queryFn: () => apiGet<{
      active_servers: number;
      total_active_tools: number;
      total_est_schema_tokens: number;
      option_paralysis_threshold: number;
      option_paralysis_warning: boolean;
      recommended_action: string;
      servers: Array<{ id: string; tools_count: number; est_schema_tokens: number; enabled: boolean }>;
    }>('/api/v4/mcp/token-budget'),
  });
  const toolsQuery = useQuery({
    queryKey: ['mcp-tools', searchTool],
    queryFn: () => apiGet<{ matches: Array<{ server: string; name: string; description: string }> }>(`/api/mcp-hub/tools?q=${encodeURIComponent(searchTool)}`),
    enabled: searchTool.trim().length > 0,
  });

  const servers = hubQuery.data?.servers || [];
  const budget = tokenBudgetQuery.data;

  const barOption = useMemo(() => {
    const list = (budget?.servers || []).slice(0, 10);
    return {
      grid: { top: 18, right: 20, bottom: 28, left: 130 },
      xAxis: { type: 'value', name: 'est tokens', nameTextStyle: { fontSize: 10 }, splitLine: { lineStyle: { color: theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(9,9,11,0.07)' } } },
      yAxis: { type: 'category', data: list.map((s) => s.id), axisLabel: { fontSize: 11 } },
      series: [{
        type: 'bar',
        data: list.map((s) => ({
          value: s.est_schema_tokens,
          itemStyle: { color: s.est_schema_tokens > 4000 ? '#f59e0b' : '#10b981', borderRadius: [0, 4, 4, 0] },
        })),
      }],
    };
  }, [budget, theme]);

  const registerMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!srvId.trim() || !srvCmd.trim()) return;
    try {
      await apiPost('/api/mcp-hub/register', { id: srvId.trim(), command: srvCmd.trim(), transport: 'stdio' });
      toast.success(tr(lang, 'MCP server registered cleanly', 'MCP 服务已登记'));
      setDrawerOpen(false);
      setSrvId('');
      setSrvCmd('');
      hubQuery.refetch();
      tokenBudgetQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  return (
    <div className="space-y-4">
      {budget?.option_paralysis_warning && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/35 flex items-start justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-[var(--status-warn)] shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-[var(--text-primary)]">
                {tr(lang, `Context Bloat Alert: ${budget.total_active_tools} tools loaded (~${budget.total_est_schema_tokens.toLocaleString()} tokens/turn)`, `工具过多预警：当前加载 ${budget.total_active_tools} 个工具（每轮先吃掉约 ${budget.total_est_schema_tokens.toLocaleString()} Tokens）`)}
              </div>
              <div className="text-[var(--text-secondary)] mt-0.5">{budget.recommended_action}</div>
            </div>
          </div>
          <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-[var(--bg-canvas)] shrink-0">Threshold: 30</span>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-6 surface-panel rounded-xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold">{tr(lang, 'Schema Token Overhead per MCP', '各 MCP 服务 Schema 上下文占用')}</h2>
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              {budget?.total_est_schema_tokens?.toLocaleString() || 0} est tok
            </span>
          </div>
          <ErrorBoundary fallbackLabel="MCP Token Chart">
            <Suspense fallback={<PanelSkeleton height="240px" />}>
              <EChartsPanel option={barOption} theme={theme} height="240px" />
            </Suspense>
          </ErrorBoundary>
        </div>

        <div className="xl:col-span-6 surface-panel rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold">{tr(lang, 'Meta-MCP JIT Tool Search', 'Meta-MCP 按需工具检索')}</h3>
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="btn-press flex items-center gap-1 px-2.5 py-1 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] text-xs font-medium"
            >
              <Plus className="w-3.5 h-3.5" />{tr(lang, 'Register MCP', '登记服务')}
            </button>
          </div>
          <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <input
              value={searchTool}
              onChange={(e) => setSearchTool(e.target.value)}
              placeholder={tr(lang, 'Search across registered servers without loading all schemas...', '按需搜索某项能力而不全量加载所有 Schema...')}
              className="bg-transparent outline-none text-xs w-full"
            />
          </div>
          <div className="space-y-1.5 max-h-[180px] overflow-y-auto text-xs">
            {(toolsQuery.data?.matches || []).map((m, idx) => (
              <div key={`${m.server}-${m.name}-${idx}`} className="p-2 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
                <div className="font-mono text-[11px]">{m.server} / {m.name}</div>
                <div className="text-[11px] text-[var(--text-muted)] truncate">{m.description}</div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="surface-panel rounded-xl overflow-hidden">
        <div className="px-4 py-3 hairline-b flex items-center justify-between">
          <h3 className="text-xs font-semibold">{tr(lang, 'Registered MCP Fleet & Client Parity', '全端 MCP 服务清单与同步矩阵')}</h3>
          <button
            type="button"
            onClick={() => apiPost('/api/mcp-hub/import', {}).then(() => { toast.success('Refreshed'); hubQuery.refetch(); }).catch((e) => toast.error(e.message))}
            className="btn-press flex items-center gap-1 px-2 py-1 rounded border border-[var(--border-hairline)] text-xs"
          >
            <RefreshCw className="w-3 h-3" />{tr(lang, 'Import Local', '扫本机导入')}
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="hairline-b bg-[var(--bg-canvas)] text-[11px] text-[var(--text-muted)]">
                <th className="py-2 px-4">ID</th>
                <th className="py-2 px-3">Transport</th>
                <th className="py-2 px-3">Status</th>
                <th className="py-2 px-4">Clients</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-hairline)]">
              {servers.map((s) => (
                <tr key={s.id} className="hover:bg-[var(--bg-hover)]">
                  <td className="py-2 px-4 font-mono">{s.id}</td>
                  <td className="py-2 px-3 font-mono text-[11px] text-[var(--text-secondary)]">{s.transport}</td>
                  <td className="py-2 px-3 font-mono text-[11px] text-[var(--status-ok)]">{s.status}</td>
                  <td className="py-2 px-4 font-mono text-[11px] text-[var(--text-muted)]">
                    {Object.entries(s.client_presence || {}).map(([k, v]) => `${k}:${v}`).join(' | ') || '-'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <DetailDrawer open={drawerOpen} title={tr(lang, 'Register Canonical MCP Server', '注册 MCP 服务（零密钥安全存根）')} onClose={() => setDrawerOpen(false)}>
        <form onSubmit={registerMcp} className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span>Server ID</span>
            <input value={srvId} onChange={(e) => setSrvId(e.target.value)} placeholder="my-server" className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <label className="block space-y-1">
            <span>Command</span>
            <input value={srvCmd} onChange={(e) => setSrvCmd(e.target.value)} placeholder="node server.mjs" className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <button type="submit" className="btn-press w-full py-2 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium">
            {tr(lang, 'Register', '保存注册')}
          </button>
        </form>
      </DetailDrawer>
    </div>
  );
}
