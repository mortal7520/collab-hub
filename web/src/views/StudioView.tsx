import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, AlertTriangle, CheckCircle2, Plus, RefreshCw, Search, ShieldCheck, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { DetailDrawer } from '../components/DetailDrawer';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiGet, apiPost } from '../lib/api';
import { escapeMarkmapText, formatRelativeTime, formatStateLabel, Lang, tr } from '../lib/i18n';
import type { EvolutionSummaryResponse, QualityAuditReport } from '../lib/types';

const EChartsPanel = lazy(() => import('../viz/EChartsPanel'));
const MarkmapCard = lazy(() => import('../viz/MarkmapCard'));

interface StudioViewProps {
  lang: Lang;
  theme: 'dark' | 'light';
  overview: Record<string, unknown>;
  projectDir: string;
}

export function StudioView({ lang, theme, overview, projectDir }: StudioViewProps) {
  const [subTab, setSubTab] = useState<'cost' | 'mcp' | 'skills' | 'system'>('cost');

  // Cost / Budget state
  const [budgetDrawer, setBudgetDrawer] = useState(false);
  const [batchId, setBatchId] = useState('');
  const [maxTokens, setMaxTokens] = useState('400000');
  const [maxUsd, setMaxUsd] = useState('12');

  // MCP state
  const [searchTool, setSearchTool] = useState('');
  const [mcpDrawer, setMcpDrawer] = useState(false);
  const [srvId, setSrvId] = useState('');
  const [srvCmd, setSrvCmd] = useState('');

  // Skills state
  const [guideQ, setGuideQ] = useState('');

  // System / Memory state
  const [memDrawer, setMemDrawer] = useState(false);
  const [memTitle, setMemTitle] = useState('');
  const [memSlug, setMemSlug] = useState('');
  const [memContent, setMemContent] = useState('');
  const [grepPattern, setGrepPattern] = useState('');
  const [toolkitOut, setToolkitOut] = useState('');
  const [qualityReport, setQualityReport] = useState<QualityAuditReport | null>(null);
  const [qualityBusy, setQualityBusy] = useState(false);
  const [compInput, setCompInput] = useState('');
  const [compResult, setCompResult] = useState<{
    mode_used: string;
    original_chars: number;
    compressed_chars: number;
    saved_pct: number;
    text: string;
  } | null>(null);
  const [compBusy, setCompBusy] = useState(false);

  const activeProject = useMemo(() => {
    const clean = String(projectDir || '').trim().replace(/[\\/]+$/, '');
    if (!clean) return '';
    return clean.split(/[\\/]/).pop() || '';
  }, [projectDir]);

  const [memProject, setMemProject] = useState(() => activeProject || 'default');
  useEffect(() => {
    if (activeProject) setMemProject(activeProject);
  }, [activeProject]);

  // Queries (loaded strictly per active sub-tab)
  const budgetsQuery = useQuery({
    queryKey: ['v4-batch-budgets'],
    queryFn: () => apiGet<{ budgets: Array<{ batch_id: string; spent_tokens: number; max_tokens: number; spent_cost_usd: number; max_cost_usd: number; status: string; paused_reason?: string }> }>('/api/v4/batch-budgets'),
    enabled: subTab === 'cost',
  });

  const hubQuery = useQuery({
    queryKey: ['mcp-hub'],
    queryFn: () => apiGet<{ servers: Array<{ id: string; name?: string; transport: string; enabled: boolean; status: string; tools_count?: number; client_presence?: Record<string, string> }> }>('/api/mcp-hub'),
    enabled: subTab === 'mcp',
  });
  const mcpBudgetQuery = useQuery({
    queryKey: ['v4-mcp-budget'],
    queryFn: () => apiGet<{
      active_servers: number;
      total_active_tools: number;
      total_est_schema_tokens: number;
      option_paralysis_threshold: number;
      option_paralysis_warning: boolean;
      recommended_action: string;
    }>('/api/v4/mcp/token-budget'),
    enabled: subTab === 'mcp',
  });
  const toolsQuery = useQuery({
    queryKey: ['mcp-tools', searchTool],
    queryFn: () => apiGet<{ matches: Array<{ server: string; name: string; description: string }> }>(`/api/mcp-hub/tools?q=${encodeURIComponent(searchTool)}`),
    enabled: subTab === 'mcp' && searchTool.trim().length > 0,
  });

  const skillsQuery = useQuery({
    queryKey: ['skills-hub'],
    queryFn: () => apiGet<{ skills: Array<{ name: string; title?: string; description: string; canonical_client: string }> }>('/api/skills-hub'),
    enabled: subTab === 'skills',
  });
  const guidesQuery = useQuery({
    queryKey: ['skills-guides', guideQ],
    queryFn: () => apiGet<{ matches: Array<{ id: string; name: string; topic: string; when_to_use: string; path: string }> }>(`/api/skills/guides?q=${encodeURIComponent(guideQ)}`),
    enabled: subTab === 'skills',
  });
  const parityQuery = useQuery({
    queryKey: ['rule-parity', projectDir],
    queryFn: () => apiGet<{ in_sync: boolean; files: Array<{ path: string; exists: boolean; lines: number; sha256: string | null; directives: string[] }> }>(
      projectDir ? `/api/v4/rules/parity?project_dir=${encodeURIComponent(projectDir)}` : '/api/v4/rules/parity',
    ),
    enabled: subTab === 'skills',
  });

  const freshnessQuery = useQuery({
    queryKey: ['v4-mem-freshness', projectDir, activeProject],
    queryFn: () => {
      const qs = new URLSearchParams();
      if (projectDir) qs.set('project_dir', projectDir);
      if (activeProject) qs.set('project', activeProject);
      const q = qs.toString();
      return apiGet<{ total_notes: number; stale_count: number; speculative_count: number; notes: Array<{ slug: string; title: string; trust_tier: string; freshness_status: string; missing_paths: string[] }> }>(
        q ? `/api/v4/memory/freshness?${q}` : '/api/v4/memory/freshness',
      );
    },
    enabled: subTab === 'system',
  });
  const memQuery = useQuery({
    queryKey: ['memory-list', activeProject],
    queryFn: () => apiGet<{ results: Array<{ slug: string; title: string; trust_tier: string; preview: string; updated_at: string }> }>(
      activeProject ? `/api/memory?project=${encodeURIComponent(activeProject)}` : '/api/memory',
    ),
    enabled: subTab === 'system',
  });
  const doctorQuery = useQuery({
    queryKey: ['doctor'],
    queryFn: () => apiGet<{ overall: string; checks: Array<{ id: string; status: string; detail: string }> }>('/api/doctor'),
    enabled: subTab === 'system',
  });
  const eventsQuery = useQuery({
    queryKey: ['events-list'],
    queryFn: () => apiGet<{ events: Array<{ id: number; event_type: string; actor: string; created_at: string }> }>('/api/events?limit=15'),
    enabled: subTab === 'system',
  });
  const evolveQuery = useQuery({
    queryKey: ['system-evolve'],
    queryFn: () => apiGet<EvolutionSummaryResponse>('/api/system/evolve?limit=12'),
    enabled: subTab === 'system',
    retry: false,
  });

  // Cost Metrics & Charts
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
  }));

  const rawAgents = (overview.telemetry as Record<string, unknown> | undefined)?.agents;
  const agentList: Array<{ member: string; success_rate: number | null }> = Array.isArray(rawAgents)
    ? rawAgents.map((a) => ({
        member: String((a as Record<string, unknown>).member || 'agent'),
        success_rate: (a as { success_rate?: number | null }).success_rate ?? null,
      }))
    : (rawAgents && typeof rawAgents === 'object'
      ? Object.entries(rawAgents as Record<string, Record<string, unknown>>).map(([member, stats]) => ({
          member,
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
            fill: theme === 'dark' ? '#9a9488' : '#6e6b64',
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
      ...normalizedClients.map((c) => ({ source: c.client, target: 'CollabHub Router', value: c.tokens_7d })),
      ...(cachedTok > 0 ? [{ source: 'CollabHub Router', target: 'Cache Hit Tokens', value: cachedTok }] : []),
      ...(uncachedTok > 0 ? [{ source: 'CollabHub Router', target: 'Uncached Billed Tokens', value: uncachedTok }] : []),
    ];
    const nodeColors = theme === 'dark'
      ? ['#38bdf8', '#34d399', '#fbbf24', '#fb7185']
      : ['#0ea5e9', '#10b981', '#f59e0b', '#e11d48'];

    return {
      color: nodeColors,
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
        left: 14,
        right: 145,
        top: 14,
        bottom: 14,
        nodeWidth: 12,
        nodeGap: 14,
        data: allNodes,
        links,
        lineStyle: { color: 'gradient', curveness: 0.45, opacity: 0.38 },
        label: { color: theme === 'dark' ? '#f1f5f9' : '#0f172a', fontSize: 11 },
      }],
    };
  }, [clients, totals, theme, lang]);

  const barOption = useMemo(() => {
    const rows = agentList.length > 0 ? agentList : [{ member: 'idle', success_rate: 100 }];
    return {
      grid: { top: 20, right: 16, bottom: 26, left: 42 },
      xAxis: { type: 'category', data: rows.map((a) => a.member) },
      yAxis: { type: 'value', max: 100, splitLine: { lineStyle: { color: theme === 'dark' ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.07)' } } },
      series: [{
        name: 'Success %',
        type: 'bar',
        barWidth: 26,
        data: rows.map((a) => {
          const sr = a.success_rate;
          if (sr === null || sr === undefined) return 100;
          return sr <= 1 ? Number((sr * 100).toFixed(1)) : Number(sr);
        }),
        itemStyle: { color: theme === 'dark' ? '#38bdf8' : '#0ea5e9', borderRadius: [6, 6, 0, 0] },
      }],
    };
  }, [agentList, theme]);

  const skillsMindmap = useMemo(() => {
    const skillLines = (skillsQuery.data?.skills || []).slice(0, 10).map((s) => `  - **${escapeMarkmapText(s.name)}** (${escapeMarkmapText(s.canonical_client)})`).join('\n');
    const guideLines = (guidesQuery.data?.matches || []).slice(0, 8).map((g) => `  - [${escapeMarkmapText(g.topic)}] ${escapeMarkmapText(g.name)}`).join('\n');
    const missingTxt = tr(lang, 'missing', '缺失');
    const ruleLines = (parityQuery.data?.files || []).map((f) => `  - ${escapeMarkmapText(f.path)}: ${f.exists ? `${f.lines}L` : missingTxt}`).join('\n');
    return `# ${tr(lang, 'Skills & Rules', '技能与规范导图')}\n- ${tr(lang, 'Guides', '可复用经验')}\n${guideLines || '  - None'}\n- ${tr(lang, 'Installed Skills', '已装技能')}\n${skillLines || '  - None'}\n- ${tr(lang, 'Client Rules', '客户端规范')}\n${ruleLines || '  - None'}`;
  }, [skillsQuery.data, guidesQuery.data, parityQuery.data, lang]);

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
      toast.success(tr(lang, 'Batch budget saved', '单批预算上限已保存'));
      setBudgetDrawer(false);
      budgetsQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const registerMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!srvId.trim() || !srvCmd.trim()) return;
    try {
      await apiPost('/api/mcp-hub/register', { id: srvId.trim(), command: srvCmd.trim(), transport: 'stdio' });
      toast.success(tr(lang, 'MCP registered', 'MCP 服务已登记'));
      setMcpDrawer(false);
      setSrvId('');
      setSrvCmd('');
      hubQuery.refetch();
      mcpBudgetQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const writeMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memSlug.trim() || !memContent.trim()) return;
    try {
      await apiPost('/api/memory/write', {
        project: memProject.trim() || activeProject || 'default',
        slug: memSlug.trim(),
        title: memTitle.trim() || memSlug.trim(),
        content: memContent.trim(),
        trust_tier: 'observed',
      });
      toast.success(tr(lang, 'Memory saved', '项目记忆已写入'));
      setMemDrawer(false);
      setMemSlug('');
      setMemTitle('');
      setMemContent('');
      memQuery.refetch();
      freshnessQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const runAstSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!grepPattern.trim()) return;
    try {
      const res = await apiPost('/api/toolkit/ast', { pattern: grepPattern.trim(), project_dir: projectDir || undefined });
      setToolkitOut(JSON.stringify(res, null, 2));
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const runQualityAudit = async () => {
    setQualityBusy(true);
    try {
      const res = await apiPost<QualityAuditReport>('/api/quality/audit', {
        project_dir: projectDir || undefined,
        strict: true,
      });
      setQualityReport(res);
      toast.success(tr(lang, `Quality Audit: ${res.score}/100 (Grade ${res.grade})`, `严格质量审计完成：${res.score}/100 (${res.grade} 级)`));
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setQualityBusy(false);
    }
  };

  const runSelfAnalysis = async () => {
    try {
      await apiPost('/api/system/evolve', { action: 'analyze', project_dir: projectDir || undefined });
      evolveQuery.refetch();
      toast.success(tr(lang, 'Self-evolution analysis updated', '自进化分析列表已更新'));
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const runCompress = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = compInput.trim();
    if (!raw) return;
    setCompBusy(true);
    try {
      const res = await apiPost<{
        mode_used: string;
        original_chars: number;
        compressed_chars: number;
        saved_pct: number;
        text: string;
      }>('/api/context/compress', { text: raw, mode: 'auto' });
      setCompResult(res);
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setCompBusy(false);
    }
  };

  const mcpBudget = mcpBudgetQuery.data;

  return (
    <div className="space-y-7">
      <div className="space-y-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{tr(lang, 'Usage, Tools & Settings', '用量、工具与设置')}</h1>
          <p className="text-[13px] text-[var(--text-muted)] mt-1">
            {tr(lang, 'Cost efficiency, MCP context footprint, skills parity, and project memory.', '查看费用节省、控制 MCP 工具膨胀、检查跨端规则对齐和项目记忆保鲜。')}
          </p>
        </div>

        <div
          className="flex flex-wrap items-center gap-6 hairline-b text-[13px]"
          role="tablist"
          aria-label={tr(lang, 'Studio sections', '用量与设置子页签')}
        >
          {([
            { id: 'cost', label: tr(lang, 'Cost & Tokens', '费用与缓存') },
            { id: 'mcp', label: tr(lang, 'MCP Services', 'MCP 服务管理') },
            { id: 'skills', label: tr(lang, 'Skills & Rules', '技能与规范') },
            { id: 'system', label: tr(lang, 'Memory & Health', '记忆与系统体检') },
          ] as const).map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={subTab === t.id}
              data-studio-tab={t.id}
              onClick={() => setSubTab(t.id)}
              className={`pb-3 -mb-px transition-colors ${
                subTab === t.id
                  ? 'border-b-2 border-[var(--accent-primary)] text-[var(--text-primary)] font-semibold'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {subTab === 'cost' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="paper-card rounded-2xl p-5">
              <div className="text-xs text-[var(--text-muted)]">{tr(lang, '7-Day Cache Saved', '近 7 天缓存已省')}</div>
              <div className="text-2xl font-semibold text-[var(--status-ok)] tabular mt-1">
                ${Number(totals.est_cache_savings_usd_7d ?? totals.cache_saved_usd_7d ?? 0).toFixed(2)}
              </div>
            </div>
            <div className="paper-card rounded-2xl p-5">
              <div className="text-xs text-[var(--text-muted)]">{tr(lang, '7-Day Net API Spend', '近 7 天净消耗')}</div>
              <div className="text-2xl font-semibold text-[var(--text-primary)] tabular mt-1">
                ${Number(totals.est_cost_usd_7d || 0).toFixed(2)}
              </div>
            </div>
            <div className="paper-card rounded-2xl p-5">
              <div className="text-xs text-[var(--text-muted)]">{tr(lang, 'Prompt Cache Hit Rate', '缓存命中率')}</div>
              <div className="text-2xl font-semibold text-[var(--text-primary)] tabular mt-1">
                {Number(totals.cache_hit_rate_pct || 0).toFixed(1)}%
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <div className="xl:col-span-7 paper-card rounded-2xl p-5 space-y-2">
              <h2 className="text-sm font-semibold">{tr(lang, '7-Day Token Flow', '近 7 天 Token 流向与缓存节省')}</h2>
              <ErrorBoundary lang={lang} fallbackLabel={tr(lang, 'Token Flow', 'Token 流向图')}>
                <Suspense fallback={<PanelSkeleton height="260px" lang={lang} />}>
                  <EChartsPanel option={sankeyOption} theme={theme} height="260px" />
                </Suspense>
              </ErrorBoundary>
            </div>
            <div className="xl:col-span-5 paper-card rounded-2xl p-5 space-y-2">
              <h2 className="text-sm font-semibold">{tr(lang, 'Completion Rate by Assistant (%)', '各助手完成成功率')}</h2>
              <ErrorBoundary lang={lang} fallbackLabel={tr(lang, 'Completion Bar', '助手成功率图')}>
                <Suspense fallback={<PanelSkeleton height="260px" lang={lang} />}>
                  <EChartsPanel option={barOption} theme={theme} height="260px" />
                </Suspense>
              </ErrorBoundary>
            </div>
          </div>

          <div className="paper-card rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold">{tr(lang, 'Per-Batch Budget Guardrails', '单批成本硬封顶')}</h3>
                <p className="text-xs text-[var(--text-muted)] mt-0.5">{tr(lang, 'Auto-pauses downstream spawns if a loop exceeds limits.', '防止死循环烧超额度，触达即停。')}</p>
              </div>
              <button type="button" onClick={() => setBudgetDrawer(true)} className="btn-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl accent-btn text-xs font-medium">
                <Plus className="w-3.5 h-3.5" />{tr(lang, 'Set Limit', '设置上限')}
              </button>
            </div>
            {(budgetsQuery.data?.budgets || []).length === 0 ? (
              <div className="rounded-xl subtle-band p-5 text-center text-xs text-[var(--text-muted)]">
                {tr(lang, 'No per-batch budget limits set yet. Click "Set Limit" to enforce a hard token or USD ceiling on any batch.', '暂未设置单批成本上限。点击右上角“设置上限”即可对任意任务批次开启 Token / 美元硬封顶。')}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                {(budgetsQuery.data?.budgets || []).map((b) => (
                  <div key={b.batch_id} className="p-3.5 rounded-xl subtle-band flex items-center justify-between">
                    <div>
                      <div className="font-mono font-medium">{b.batch_id}</div>
                      <div className="text-[var(--text-muted)] tabular mt-0.5">
                        {Number(b.spent_tokens || 0).toLocaleString()} / {b.max_tokens ? Number(b.max_tokens).toLocaleString() : tr(lang, 'unlimited', '不限')} tok | ${Number(b.spent_cost_usd || 0).toFixed(2)}
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 rounded-md font-medium whitespace-nowrap ${b.status === 'paused_budget' ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]' : 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'}`}>
                      {b.status === 'paused_budget' ? tr(lang, 'Paused', '已触发封顶') : tr(lang, 'Active', '监控保护中')}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {subTab === 'mcp' && (
        <div className="space-y-5">
          {mcpBudget && (
            <div className={`p-4 rounded-2xl flex flex-wrap items-center justify-between gap-3 text-[13px] ${mcpBudget.option_paralysis_warning ? 'bg-[var(--status-warn-bg)] border border-[var(--status-warn)]/30' : 'paper-card'}`}>
              <div className="flex items-start gap-2.5">
                {mcpBudget.option_paralysis_warning && <AlertTriangle className="w-4 h-4 text-[var(--status-warn)] shrink-0 mt-0.5" />}
                <div>
                  <div className="font-semibold">
                    {tr(lang, `${mcpBudget.total_active_tools} active MCP tools (~${mcpBudget.total_est_schema_tokens.toLocaleString()} tokens/turn)`, `当前已启用 ${mcpBudget.total_active_tools} 个 MCP 工具（每轮约占 ${mcpBudget.total_est_schema_tokens.toLocaleString()} Tokens）`)}
                  </div>
                  <div className="text-xs text-[var(--text-secondary)] mt-0.5">{mcpBudget.recommended_action}</div>
                </div>
              </div>
              <span className="font-mono text-xs px-2.5 py-1 rounded-lg bg-[var(--bg-surface)]">
                {mcpBudget.total_active_tools} / {mcpBudget.option_paralysis_threshold}
              </span>
            </div>
          )}

          <div className="paper-card rounded-2xl p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold">{tr(lang, 'On-Demand Tool Search', '按需检索 MCP 工具')}</h3>
              <button type="button" onClick={() => setMcpDrawer(true)} className="btn-press inline-flex items-center gap-1 px-3 py-1.5 rounded-xl accent-btn font-medium">
                <Plus className="w-3.5 h-3.5" />{tr(lang, 'Add MCP', '登记服务')}
              </button>
            </div>
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              <input
                value={searchTool}
                onChange={(e) => setSearchTool(e.target.value)}
                placeholder={tr(lang, 'Search across registered MCP tools without loading everything...', '输入关键词查具体工具...')}
                className="bg-transparent outline-none w-full"
              />
            </div>
            {searchTool.trim().length > 0 && !toolsQuery.isLoading && (toolsQuery.data?.matches || []).length === 0 ? (
              <div className="p-3 rounded-xl subtle-band text-[var(--text-muted)]">
                {tr(lang, `No MCP tools matched "${searchTool.trim()}".`, `未找到匹配“${searchTool.trim()}”的 MCP 工具。`)}
              </div>
            ) : (toolsQuery.data?.matches || []).length > 0 && (
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {(toolsQuery.data?.matches || []).map((m, idx) => (
                  <div key={`${m.server}-${m.name}-${idx}`} className="p-2.5 rounded-xl subtle-band">
                    <div className="font-mono font-medium">{m.server} / {m.name}</div>
                    <div className="text-[var(--text-muted)] truncate mt-0.5">{m.description}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="paper-card rounded-2xl overflow-hidden">
            <div className="px-5 py-4 hairline-b flex items-center justify-between">
              <h3 className="text-sm font-semibold">{tr(lang, 'Connected MCP Fleet', '已连接的 MCP 服务清单')}</h3>
              <button
                type="button"
                onClick={() => apiPost('/api/mcp-hub/import', {}).then(() => { toast.success(tr(lang, 'Local configs imported', '已扫描本机配置')); hubQuery.refetch(); }).catch((e) => toast.error(e.message))}
                className="btn-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg ghost-btn text-xs"
              >
                <RefreshCw className="w-3 h-3" />{tr(lang, 'Import Local', '扫描本机导入')}
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="hairline-b subtle-band text-[var(--text-muted)]">
                    <th className="py-2.5 px-5 font-medium">ID</th>
                    <th className="py-2.5 px-3 font-medium">{tr(lang, 'Transport', '传输方式')}</th>
                    <th className="py-2.5 px-3 font-medium">{tr(lang, 'Status', '状态')}</th>
                    <th className="py-2.5 px-5 font-medium">{tr(lang, 'Clients', '客户端对齐')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {(hubQuery.data?.servers || []).length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-8 text-center text-xs text-[var(--text-muted)]">
                        {tr(lang, 'No MCP servers registered yet. Click "Import Local" to scan client configs or "Add MCP" to register one.', '暂未登记任何 MCP 服务。点击“扫描本机导入”自动发现已有配置，或点击“登记服务”手动添加。')}
                      </td>
                    </tr>
                  ) : (hubQuery.data?.servers || []).map((s) => {
                    const st = s.status || 'online';
                    const entries = Object.entries(s.client_presence || {});
                    return (
                      <tr key={s.id} className="hover:bg-[var(--bg-hover)]">
                        <td className="py-3 px-5 font-mono font-medium">{s.id}</td>
                        <td className="py-3 px-3 font-mono text-[var(--text-secondary)]">{s.transport || 'stdio'}</td>
                        <td className="py-3 px-3">
                          <span className={`inline-flex px-2 py-0.5 rounded-md text-[11px] font-medium whitespace-nowrap ${
                            st === 'error' || st === 'offline'
                              ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]'
                              : 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'
                          }`}>
                            {formatStateLabel(lang, st)}
                          </span>
                        </td>
                        <td className="py-3 px-5">
                          <div className="flex flex-wrap gap-1.5">
                            {entries.length > 0 ? entries.map(([k, v]) => (
                              <span
                                key={k}
                                className={`px-2 py-0.5 rounded-md text-[11px] font-mono ${
                                  v === 'present'
                                    ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'
                                    : v === 'drifted'
                                      ? 'bg-[var(--status-warn-bg)] text-[var(--status-warn)]'
                                      : 'subtle-band text-[var(--text-muted)]'
                                }`}
                              >
                                {k}: {v === 'present' ? tr(lang, 'aligned', '已同步') : v === 'drifted' ? tr(lang, 'drifted', '版本有差异') : tr(lang, 'missing', '未配置')}
                              </span>
                            )) : <span className="text-[var(--text-muted)]">-</span>}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {subTab === 'skills' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <div className="xl:col-span-6 paper-card rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">{tr(lang, 'Client Rule Files', '多客户端规范对齐')}</h2>
                <span className={`inline-flex items-center gap-1 text-xs font-medium ${parityQuery.data?.in_sync ? 'text-[var(--status-ok)]' : 'text-[var(--status-warn)]'}`}>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {parityQuery.data?.in_sync ? tr(lang, 'Aligned', '已对齐') : tr(lang, 'Check Missing', '部分待补齐')}
                </span>
              </div>
              <div className="space-y-2 text-xs">
                {(parityQuery.data?.files || []).length === 0 ? (
                  <div className="p-4 rounded-xl subtle-band text-center text-[var(--text-muted)]">
                    {tr(lang, 'No client rule files inspected yet for this workspace.', '当前工作区暂未扫描到客户端规范文件。')}
                  </div>
                ) : (parityQuery.data?.files || []).map((f) => (
                  <div key={f.path} className="p-3 rounded-xl subtle-band flex items-center justify-between gap-2">
                    <span className="font-mono">{f.path}</span>
                    <span className="font-mono text-[var(--text-muted)]">{f.exists ? `${f.lines}L (${f.sha256})` : tr(lang, 'missing', '缺失')}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="xl:col-span-6 paper-card rounded-2xl p-5 space-y-2">
              <h2 className="text-sm font-semibold">{tr(lang, 'Skills & Guides Map', '技能与经验导图')}</h2>
              <ErrorBoundary lang={lang} fallbackLabel={tr(lang, 'Skills Map', '技能导图')}>
                <Suspense fallback={<PanelSkeleton height="280px" lang={lang} />}>
                  <MarkmapCard markdown={skillsMindmap} height="280px" />
                </Suspense>
              </ErrorBoundary>
            </div>
          </div>

          <div className="paper-card rounded-2xl p-5 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{tr(lang, 'Reusable Guides & Pointers', '跨项目可复用经验路标')}</h3>
              <input
                aria-label={tr(lang, 'Search reusable guides', '搜索可复用经验')}
                value={guideQ}
                onChange={(e) => setGuideQ(e.target.value)}
                placeholder={tr(lang, 'Search topic...', '搜索关键词...')}
                className="px-3 py-1.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)]"
              />
            </div>
            {(guidesQuery.data?.matches || []).length === 0 ? (
              <div className="p-5 rounded-xl subtle-band text-center text-[var(--text-muted)]">
                {tr(lang, 'No matching reusable guides found.', '暂无匹配的可复用经验路标。')}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {(guidesQuery.data?.matches || []).map((g) => (
                  <div key={g.id} className="p-3.5 rounded-xl subtle-band space-y-1">
                    <div className="flex items-center justify-between gap-2 font-medium">
                      <span>{g.name}</span>
                      <span className="text-[11px] px-2 py-0.5 rounded-md bg-[var(--bg-surface)] text-[var(--text-muted)]">{g.topic}</span>
                    </div>
                    <p className="text-[var(--text-secondary)] leading-relaxed">{g.when_to_use}</p>
                    <div className="font-mono text-[11px] text-[var(--text-muted)] truncate">{g.path}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {subTab === 'system' && (
        <div className="space-y-5">
          <div className="paper-card rounded-2xl p-5 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold">{tr(lang, 'Project Memory & Freshness Check', '项目记忆与防过期巡检')}</h2>
                <p className="text-[var(--text-muted)] mt-0.5">
                  {tr(
                    lang,
                    `stale=${freshnessQuery.data?.stale_count || 0} | speculative=${freshnessQuery.data?.speculative_count || 0} | saved=${(memQuery.data?.results || []).length}`,
                    `过期 ${freshnessQuery.data?.stale_count || 0} | 待验猜测 ${freshnessQuery.data?.speculative_count || 0} | 已存笔记 ${(memQuery.data?.results || []).length}`,
                  )}
                </p>
              </div>
              <button type="button" onClick={() => setMemDrawer(true)} className="btn-press inline-flex items-center gap-1 px-3 py-1.5 rounded-xl accent-btn font-medium">
                <Plus className="w-3.5 h-3.5" />{tr(lang, 'Write Note', '记一条新记忆')}
              </button>
            </div>
            {(freshnessQuery.data?.notes || []).length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-60 overflow-y-auto">
                {(freshnessQuery.data?.notes || []).map((n) => (
                  <div key={n.slug} className="p-3.5 rounded-xl subtle-band flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium truncate">{n.title || n.slug}</div>
                      <div className="font-mono text-[11px] text-[var(--text-muted)] mt-0.5">
                        {tr(lang, 'tier', '层级')}={n.trust_tier} {n.missing_paths.length ? `| ${tr(lang, 'missing', '缺失')}: ${n.missing_paths.join(', ')}` : ''}
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 rounded-md shrink-0 ${n.freshness_status === 'fresh' ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]' : 'bg-[var(--status-warn-bg)] text-[var(--status-warn)]'}`}>
                      {n.freshness_status}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <div className="pt-2 border-t border-[var(--border-hairline)] space-y-2">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                {tr(lang, 'Governed Memory Notes', '已归档受控记忆笔记')}
              </div>
              {(memQuery.data?.results || []).length === 0 ? (
                <div className="p-4 rounded-xl subtle-band text-center text-[var(--text-muted)]">
                  {tr(lang, 'No governed memory notes recorded yet. Click "Write Note" to persist durable decisions for all sessions.', '暂无受控记忆笔记。点击右上角“记一条新记忆”即可沉淀跨会话项目约定。')}
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-56 overflow-y-auto">
                  {(memQuery.data?.results || []).map((m) => (
                    <div key={m.slug} className="p-3 rounded-xl subtle-band space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-[var(--text-primary)] truncate">{m.title || m.slug}</span>
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-surface)] text-[var(--text-muted)] shrink-0">
                          {m.trust_tier}
                        </span>
                      </div>
                      <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2 whitespace-pre-wrap">{m.preview}</p>
                      <div className="text-[10px] font-mono text-[var(--text-muted)]">
                        {m.slug} | {formatRelativeTime(lang, m.updated_at)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <div className="xl:col-span-6 paper-card rounded-2xl p-5 space-y-3 text-xs">
              <h3 className="text-sm font-semibold">{tr(lang, 'Code Structure Search (ast-grep)', '结构化代码搜索')}</h3>
              <form onSubmit={runAstSearch} className="flex gap-2">
                <input
                  value={grepPattern}
                  onChange={(e) => setGrepPattern(e.target.value)}
                  placeholder={tr(lang, 'Search pattern (e.g. handleV4Routes)...', '输入结构搜索词...')}
                  className="flex-1 px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono"
                />
                <button type="submit" className="btn-press px-3.5 py-2 rounded-xl accent-btn font-medium">
                  {tr(lang, 'Search', '扫描')}
                </button>
              </form>
              {toolkitOut && (
                <pre className="p-3 rounded-xl subtle-band font-mono text-[11px] max-h-56 overflow-auto">{toolkitOut}</pre>
              )}
            </div>

            <div className="xl:col-span-6 paper-card rounded-2xl p-5 space-y-3 text-xs">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold inline-flex items-center gap-1.5">
                  <Activity className="w-4 h-4 text-[var(--status-ok)]" />
                  {tr(lang, 'System Health & Recent Events', '本机自检与审计动态')}
                </h3>
                <span className="font-mono text-[var(--text-muted)]">{doctorQuery.data?.overall || 'ok'}</span>
              </div>
              <div className="space-y-1.5 max-h-56 overflow-y-auto">
                {(doctorQuery.data?.checks || []).map((c) => (
                  <div key={c.id} className="p-2.5 rounded-lg subtle-band flex items-center justify-between gap-2">
                    <span className="font-mono truncate">{c.id}: {c.detail}</span>
                    <span className="text-[var(--status-ok)] shrink-0">{c.status}</span>
                  </div>
                ))}
                {(eventsQuery.data?.events || []).slice(0, 6).map((ev) => (
                  <div key={ev.id} className="px-2.5 py-1.5 hairline-b last:border-b-0 flex items-center justify-between font-mono text-[11px] text-[var(--text-muted)]">
                    <span className="truncate">{ev.event_type} ({ev.actor})</span>
                    <span>{ev.created_at.slice(11, 19)}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <div className="xl:col-span-7 paper-card rounded-2xl p-5 space-y-3 text-xs" data-testid="quality-evolution-panel">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold inline-flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-[var(--status-ok)]" />
                  {tr(lang, 'Deliverable Quality Gate & Self-Evolution', '交付质量门禁与系统自进化')}
                </h3>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-action="run-self-analysis"
                    onClick={runSelfAnalysis}
                    className="btn-press px-2.5 py-1.5 rounded-lg ghost-btn font-medium"
                  >
                    {tr(lang, 'Run Self-Analysis', '运行自省分析')}
                  </button>
                  <button
                    type="button"
                    data-action="run-quality-audit"
                    disabled={qualityBusy}
                    onClick={runQualityAudit}
                    className="btn-press px-3 py-1.5 rounded-lg accent-btn font-medium"
                  >
                    {qualityBusy ? tr(lang, 'Auditing...', '扫描中...') : tr(lang, 'Run Strict Quality Audit', '运行严格质量审计')}
                  </button>
                </div>
              </div>

              {qualityReport && (
                <div className="p-3 rounded-xl subtle-band space-y-2" data-quality-grade={qualityReport.grade}>
                  <div className="flex items-center justify-between gap-2 font-mono">
                    <span className="font-semibold text-[var(--status-ok)]">
                      {qualityReport.score}/100 (Grade {qualityReport.grade}) | {qualityReport.verdict}
                    </span>
                    <span className="text-[var(--text-muted)]">{qualityReport.scanned_files} files</span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px]">
                    <div className="p-2 rounded bg-[var(--bg-surface)]">
                      <div className="text-[var(--text-muted)]">{tr(lang, 'Engineering', '工程完整度')}</div>
                      <div className="font-semibold">{qualityReport.dimensions.engineering_completeness.score}</div>
                    </div>
                    <div className="p-2 rounded bg-[var(--bg-surface)]">
                      <div className="text-[var(--text-muted)]">{tr(lang, 'UI Anti-Slop', '界面规范')}</div>
                      <div className="font-semibold">{qualityReport.dimensions.ui_anti_slop.score}</div>
                    </div>
                    <div className="p-2 rounded bg-[var(--bg-surface)]">
                      <div className="text-[var(--text-muted)]">{tr(lang, 'Copy Craft', '文案质量')}</div>
                      <div className="font-semibold">{qualityReport.dimensions.copy_humanizer.score}</div>
                    </div>
                    <div className="p-2 rounded bg-[var(--bg-surface)]">
                      <div className="text-[var(--text-muted)]">{tr(lang, 'Receipts', '存证数')}</div>
                      <div className="font-semibold">{qualityReport.dimensions.proof_and_review.recent_receipts_count}</div>
                    </div>
                  </div>
                </div>
              )}

              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                <div className="font-mono text-[11px] text-[var(--text-muted)]">
                  {tr(
                    lang,
                    `open=${evolveQuery.data?.summary?.open_total || 0} | applied=${evolveQuery.data?.summary?.applied_total || 0} | calibrated=${evolveQuery.data?.summary?.calibrated_pairs || 0}`,
                    `待优化 ${evolveQuery.data?.summary?.open_total || 0} | 已应用 ${evolveQuery.data?.summary?.applied_total || 0} | 已校准 ${evolveQuery.data?.summary?.calibrated_pairs || 0}`,
                  )}
                </div>
                {(evolveQuery.data?.items || []).length === 0 ? (
                  <div className="p-4 rounded-xl subtle-band text-center text-[var(--text-muted)]">
                    {tr(lang, 'No self-evolution items queued yet. Click "Run Self-Analysis" to audit recent friction and telemetry.', '暂无待处理自进化建议。点击上方“运行自省分析”即可自动汇总近期摩擦与遥测改进项。')}
                  </div>
                ) : (evolveQuery.data?.items || []).slice(0, 5).map((item) => (
                  <div key={item.item_id} className="p-2.5 rounded-lg subtle-band flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium truncate">{item.title}</div>
                      <div className="font-mono text-[11px] text-[var(--text-muted)] truncate">{item.component || item.category}</div>
                    </div>
                    <span className={`px-2 py-0.5 rounded-md font-mono shrink-0 ${item.status === 'applied' ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]' : 'bg-[var(--status-warn-bg)] text-[var(--status-warn)]'}`}>
                      {formatStateLabel(lang, item.status)}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="xl:col-span-5 paper-card rounded-2xl p-5 space-y-3 text-xs" data-testid="headroom-compressor-panel">
              <h3 className="text-sm font-semibold inline-flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-[var(--accent-primary)]" />
                {tr(lang, 'Headroom Context Compressor', '上下文降噪压缩器')}
              </h3>
              <form onSubmit={runCompress} className="space-y-2.5">
                <textarea
                  rows={4}
                  value={compInput}
                  onChange={(e) => setCompInput(e.target.value)}
                  placeholder={tr(lang, 'Paste noisy build logs or JSON array to fold before prompting...', '粘贴冗长终端日志或 JSON 数据，压降无用重复上下文...')}
                  className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono"
                />
                <button type="submit" disabled={compBusy} className="btn-press px-3.5 py-2 rounded-xl accent-btn font-medium">
                  {compBusy ? tr(lang, 'Compressing...', '压缩中...') : tr(lang, 'Compress Payload', '折叠降噪')}
                </button>
              </form>
              {compResult && (
                <div className="space-y-1.5">
                  <div className="font-mono text-[11px] text-[var(--status-ok)]">
                    mode={compResult.mode_used} | {compResult.original_chars} {'->'} {compResult.compressed_chars} chars ({compResult.saved_pct}% saved)
                  </div>
                  <pre className="p-2.5 rounded-xl subtle-band font-mono text-[11px] max-h-36 overflow-auto whitespace-pre-wrap">{compResult.text}</pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <DetailDrawer open={budgetDrawer} title={tr(lang, 'Set Batch Budget Limit', '设置单批费用封顶')} onClose={() => setBudgetDrawer(false)}>
        <form onSubmit={saveBudget} className="space-y-4 text-xs">
          <label className="block space-y-1.5">
            <span>{tr(lang, 'Batch ID', '批次 ID')}</span>
            <input value={batchId} onChange={(e) => setBatchId(e.target.value)} placeholder="sprint_2026_11" className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <label className="block space-y-1.5">
            <span>{tr(lang, 'Max Tokens', '最大 Token 数')}</span>
            <input value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <label className="block space-y-1.5">
            <span>{tr(lang, 'Max Cost (USD)', '最大美元花费')}</span>
            <input value={maxUsd} onChange={(e) => setMaxUsd(e.target.value)} className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <button type="submit" className="btn-press w-full py-2.5 rounded-xl accent-btn font-medium">{tr(lang, 'Save Limit', '保存上限')}</button>
        </form>
      </DetailDrawer>

      <DetailDrawer open={mcpDrawer} title={tr(lang, 'Register MCP Server', '登记新的 MCP 服务')} onClose={() => setMcpDrawer(false)}>
        <form onSubmit={registerMcp} className="space-y-4 text-xs">
          <label className="block space-y-1.5">
            <span>{tr(lang, 'Server ID', '服务名称')}</span>
            <input value={srvId} onChange={(e) => setSrvId(e.target.value)} placeholder="my-tools" className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <label className="block space-y-1.5">
            <span>{tr(lang, 'Command', '启动命令')}</span>
            <input value={srvCmd} onChange={(e) => setSrvCmd(e.target.value)} placeholder="node server.mjs" className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <button type="submit" className="btn-press w-full py-2.5 rounded-xl accent-btn font-medium">{tr(lang, 'Register', '确认登记')}</button>
        </form>
      </DetailDrawer>

      <DetailDrawer open={memDrawer} title={tr(lang, 'Write Project Memory', '写入受控记忆')} onClose={() => setMemDrawer(false)}>
        <form onSubmit={writeMemory} className="space-y-3.5 text-xs">
          <label className="block space-y-1">
            <span>{tr(lang, 'Project Scope', '所属项目')}</span>
            <input value={memProject} onChange={(e) => setMemProject(e.target.value)} placeholder="default" className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <label className="block space-y-1">
            <span>Slug</span>
            <input value={memSlug} onChange={(e) => setMemSlug(e.target.value)} placeholder="decision-auth-flow" className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <label className="block space-y-1">
            <span>{tr(lang, 'Title', '标题')}</span>
            <input value={memTitle} onChange={(e) => setMemTitle(e.target.value)} placeholder="Auth Contract" className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)]" />
          </label>
          <label className="block space-y-1">
            <span>Markdown</span>
            <textarea rows={5} value={memContent} onChange={(e) => setMemContent(e.target.value)} className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <button type="submit" className="btn-press w-full py-2.5 rounded-xl accent-btn font-medium">{tr(lang, 'Save Note', '保存笔记')}</button>
        </form>
      </DetailDrawer>
    </div>
  );
}
