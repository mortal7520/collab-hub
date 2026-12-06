import { lazy, useEffect, useMemo, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, Plus, RefreshCw, Search, ShieldCheck, Sparkles } from 'lucide-react';
import { DetailDrawer } from '../components/DetailDrawer';
import { LazyPane } from '../components/ErrorBoundary';
import { ActionButton, Badge, DataTable, EmptyState, Field, INPUT_CLS, KeyValueGrid, Panel, StatTile, statusTone, TabBar } from '../components/ui';
import { apiPost } from '../lib/api';
import { preventAnd, useApiAction, usePollingResource } from '../lib/hooks';
import { escapeMarkmapText, formatRelativeTime, formatStateLabel, type Lang, tr } from '../lib/i18n';
import type { EvolutionSummaryResponse, QualityAuditReport } from '../lib/types';

const EChartsPanel = lazy(() => import('../viz/EChartsPanel'));
const MarkmapCard = lazy(() => import('../viz/MarkmapCard'));

type StudioTab = 'cost' | 'mcp' | 'skills' | 'system';
type DrawerKind = 'budget' | 'mcp' | 'mem' | null;
interface CompressRes { mode_used: string; original_chars: number; compressed_chars: number; saved_pct: number; text: string }

export function StudioView({ lang, theme, overview, projectDir }: { lang: Lang; theme: 'dark' | 'light'; overview: Record<string, unknown>; projectDir: string }) {
  const { busyKey, run } = useApiAction();
  const [subTab, setSubTab] = useState<StudioTab>('cost');
  const [drawer, setDrawer] = useState<DrawerKind>(null);
  const [searchTool, setSearchTool] = useState('');
  const [guideQ, setGuideQ] = useState('');
  const [grepPattern, setGrepPattern] = useState('');
  const [toolkitOut, setToolkitOut] = useState('');
  const [qualityReport, setQualityReport] = useState<QualityAuditReport | null>(null);
  const [compInput, setCompInput] = useState('');
  const [compResult, setCompResult] = useState<CompressRes | null>(null);

  const activeProject = useMemo(() => String(projectDir || '').trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '', [projectDir]);
  const [form, setForm] = useState({ batchId: '', maxTokens: '400000', maxUsd: '12', srvId: '', srvCmd: '', memProject: activeProject || 'default', memSlug: '', memTitle: '', memContent: '' });
  const setField = (k: keyof typeof form, v: string) => setForm((p) => ({ ...p, [k]: v }));
  useEffect(() => {
    if (activeProject) setForm((p) => ({ ...p, memProject: activeProject }));
  }, [activeProject]);

  const budgetsQ = usePollingResource<{ budgets: Array<{ batch_id: string; spent_tokens: number; max_tokens: number; spent_cost_usd: number; max_cost_usd: number; status: string }> }>(['v4-batch-budgets'], '/api/v4/batch-budgets', { enabled: subTab === 'cost' });
  const hubQ = usePollingResource<{ servers: Array<{ id: string; transport: string; status: string; client_presence?: Record<string, string> }> }>(['mcp-hub'], '/api/mcp-hub', { enabled: subTab === 'mcp' });
  const mcpBudgetQ = usePollingResource<{ total_active_tools: number; total_est_schema_tokens: number; option_paralysis_threshold: number; option_paralysis_warning: boolean; recommended_action: string }>(['v4-mcp-budget'], '/api/v4/mcp/token-budget', { enabled: subTab === 'mcp' });
  const toolsQ = usePollingResource<{ matches: Array<{ server: string; name: string; description: string }> }>(['mcp-tools', searchTool], `/api/mcp-hub/tools?q=${encodeURIComponent(searchTool)}`, { enabled: subTab === 'mcp' && searchTool.trim().length > 0 });
  const skillsQ = usePollingResource<{ skills: Array<{ name: string; canonical_client: string }> }>(['skills-hub'], '/api/skills-hub', { enabled: subTab === 'skills' });
  const guidesQ = usePollingResource<{ matches: Array<{ id: string; name: string; topic: string; when_to_use: string; path: string }> }>(['skills-guides', guideQ], `/api/skills/guides?q=${encodeURIComponent(guideQ)}`, { enabled: subTab === 'skills' });
  const parityQ = usePollingResource<{ in_sync: boolean; files: Array<{ path: string; exists: boolean; lines: number; sha256: string | null }> }>(['rule-parity', projectDir], projectDir ? `/api/v4/rules/parity?project_dir=${encodeURIComponent(projectDir)}` : '/api/v4/rules/parity', { enabled: subTab === 'skills' });

  const freshUrl = useMemo(() => {
    const qs = new URLSearchParams();
    if (projectDir) qs.set('project_dir', projectDir);
    if (activeProject) qs.set('project', activeProject);
    return qs.toString() ? `/api/v4/memory/freshness?${qs}` : '/api/v4/memory/freshness';
  }, [projectDir, activeProject]);
  const freshnessQ = usePollingResource<{ stale_count: number; speculative_count: number; notes: Array<{ slug: string; title: string; trust_tier: string; freshness_status: string; missing_paths: string[] }> }>(['v4-mem-freshness', projectDir, activeProject], freshUrl, { enabled: subTab === 'system' });
  const memQ = usePollingResource<{ results: Array<{ slug: string; title: string; trust_tier: string; preview: string; updated_at: string }> }>(['memory-list', activeProject], activeProject ? `/api/memory?project=${encodeURIComponent(activeProject)}` : '/api/memory', { enabled: subTab === 'system' });
  const doctorQ = usePollingResource<{ overall: string; checks: Array<{ id: string; status: string; detail: string }> }>(['doctor'], '/api/doctor', { enabled: subTab === 'system' });
  const eventsQ = usePollingResource<{ events: Array<{ id: number; event_type: string; actor: string; created_at: string }> }>(['events-list'], '/api/events?limit=15', { enabled: subTab === 'system' });
  const evolveQ = usePollingResource<EvolutionSummaryResponse>(['system-evolve'], '/api/system/evolve?limit=12', { enabled: subTab === 'system', retry: false });

  const liveUsage = (overview.live_usage as Record<string, unknown> | undefined) || {};
  const totals = (liveUsage.totals as Record<string, number> | undefined) || {};
  const clients = ((Array.isArray(liveUsage.clients) ? liveUsage.clients : Array.isArray(liveUsage.agents) ? liveUsage.agents : []) as Array<Record<string, unknown>>).map((c, i) => ({
    client: String(c.client || c.name || c.agent_id || `agent-${i}`),
    tokens_7d: Number(c.tokens_7d ?? c.total_7d_tokens ?? 0),
  }));

  const rawAgents = (overview.telemetry as Record<string, unknown> | undefined)?.agents;
  const agentList: Array<{ member: string; success_rate: number | null }> = Array.isArray(rawAgents)
    ? rawAgents.map((a) => ({ member: String((a as Record<string, unknown>).member || 'agent'), success_rate: (a as { success_rate?: number | null }).success_rate ?? null }))
    : rawAgents && typeof rawAgents === 'object'
      ? Object.entries(rawAgents as Record<string, Record<string, unknown>>).map(([member, st]) => ({ member, success_rate: (st?.success_rate as number | null | undefined) ?? null }))
      : [];

  const sankeyOption = useMemo(() => {
    const reserved = new Set(['CollabHub Router', 'Cache Hit Tokens', 'Uncached Billed Tokens']);
    const seen = new Set<string>();
    const norm = clients.reduce<Array<{ client: string; tokens_7d: number }>>((acc, c) => {
      if (!(c.tokens_7d > 0)) return acc;
      let lbl = c.client.trim() || 'agent';
      if (reserved.has(lbl)) lbl = `${lbl} (client)`;
      if (!seen.has(lbl)) {
        seen.add(lbl);
        acc.push({ client: lbl, tokens_7d: Math.round(c.tokens_7d) });
      }
      return acc;
    }, []);
    const totalIn = norm.reduce((s, c) => s + c.tokens_7d, 0);
    if (totalIn <= 0) return { graphic: [{ type: 'text', style: { text: tr(lang, 'No 7d token flow recorded yet', '暂无近 7 日 Token 流量记录') } }], series: [] };
    const cached = Math.min(totalIn, Math.max(0, Number(totals.cached_tokens || 0) > 0 ? Math.round(Number(totals.cached_tokens)) : Math.round((totalIn * Math.max(0, Math.min(100, Number(totals.cache_hit_rate_pct || 0)))) / 100)));
    const uncached = Math.max(0, totalIn - cached);
    const outcomes = [...(cached > 0 ? [{ name: 'Cache Hit Tokens' }] : []), ...(uncached > 0 || cached === 0 ? [{ name: 'Uncached Billed Tokens' }] : [])];
    return {
      color: theme === 'dark' ? ['#38bdf8', '#34d399', '#fbbf24', '#fb7185'] : ['#0ea5e9', '#10b981', '#f59e0b', '#e11d48'],
      series: [{
        type: 'sankey',
        data: [...norm.map((c) => ({ name: c.client })), { name: 'CollabHub Router' }, ...outcomes],
        links: [
          ...norm.map((c) => ({ source: c.client, target: 'CollabHub Router', value: c.tokens_7d })),
          ...(cached > 0 ? [{ source: 'CollabHub Router', target: 'Cache Hit Tokens', value: cached }] : []),
          ...(uncached > 0 ? [{ source: 'CollabHub Router', target: 'Uncached Billed Tokens', value: uncached }] : []),
        ],
      }],
    };
  }, [clients, totals, theme, lang]);

  const barOption = useMemo(() => {
    const list = agentList.length > 0 ? agentList : [{ member: 'idle', success_rate: 100 }];
    return {
      xAxis: { type: 'category', data: list.map((a) => a.member) },
      yAxis: { type: 'value', max: 100 },
      series: [{ name: 'Success %', type: 'bar', data: list.map((a) => (a.success_rate == null ? 100 : a.success_rate <= 1 ? Number((a.success_rate * 100).toFixed(1)) : Number(a.success_rate))), itemStyle: { color: theme === 'dark' ? '#38bdf8' : '#0ea5e9' } }],
    };
  }, [agentList, theme]);

  const skillsMindmap = useMemo(() => {
    const sLines = (skillsQ.data?.skills || []).slice(0, 10).map((s) => `  - **${escapeMarkmapText(s.name)}** (${escapeMarkmapText(s.canonical_client)})`).join('\n');
    const gLines = (guidesQ.data?.matches || []).slice(0, 8).map((g) => `  - [${escapeMarkmapText(g.topic)}] ${escapeMarkmapText(g.name)}`).join('\n');
    const rLines = (parityQ.data?.files || []).map((f) => `  - ${escapeMarkmapText(f.path)}: ${f.exists ? `${f.lines}L` : tr(lang, 'missing', '缺失')}`).join('\n');
    return `# ${tr(lang, 'Skills & Rules', '技能与规范导图')}\n- ${tr(lang, 'Guides', '可复用经验')}\n${gLines || '  - None'}\n- ${tr(lang, 'Installed Skills', '已装技能')}\n${sLines || '  - None'}\n- ${tr(lang, 'Client Rules', '客户端规范')}\n${rLines || '  - None'}`;
  }, [skillsQ.data, guidesQ.data, parityQ.data, lang]);

  const tabs = [
    { id: 'cost' as StudioTab, label: tr(lang, 'Cost & Tokens', '费用与缓存') },
    { id: 'mcp' as StudioTab, label: tr(lang, 'MCP Services', 'MCP 服务管理') },
    { id: 'skills' as StudioTab, label: tr(lang, 'Skills & Rules', '技能与规范') },
    { id: 'system' as StudioTab, label: tr(lang, 'Memory & Health', '记忆与系统体检') },
  ];
  const mcpBudget = mcpBudgetQ.data;

  const drawerConfigs = {
    budget: {
      title: tr(lang, 'Set Batch Budget Limit', '设置单批费用封顶'),
      submit: tr(lang, 'Save Limit', '保存上限'),
      fields: [
        ['batchId', tr(lang, 'Batch ID', '批次 ID'), 'sprint_2026_11', true, false],
        ['maxTokens', tr(lang, 'Max Tokens', '最大 Token 数'), '', true, false],
        ['maxUsd', tr(lang, 'Max Cost (USD)', '最大美元花费'), '', true, false],
      ] as const,
      onSubmit: () =>
        form.batchId.trim() && run(() => apiPost('/api/v4/batch-budgets', { batch_id: form.batchId.trim(), project_dir: projectDir || undefined, max_tokens: Number(form.maxTokens) || undefined, max_cost_usd: Number(form.maxUsd) || undefined }), {
          key: 'budget',
          success: tr(lang, 'Batch budget saved', '单批预算上限已保存'),
          onSuccess: () => {
            setDrawer(null);
            budgetsQ.refetch();
          },
        }),
    },
    mcp: {
      title: tr(lang, 'Register MCP Server', '登记新的 MCP 服务'),
      submit: tr(lang, 'Register', '确认登记'),
      fields: [
        ['srvId', tr(lang, 'Server ID', '服务名称'), 'my-tools', true, false],
        ['srvCmd', tr(lang, 'Command', '启动命令'), 'node server.mjs', true, false],
      ] as const,
      onSubmit: () =>
        form.srvId.trim() && form.srvCmd.trim() && run(() => apiPost('/api/mcp-hub/register', { id: form.srvId.trim(), command: form.srvCmd.trim(), transport: 'stdio' }), {
          key: 'reg-mcp',
          success: tr(lang, 'MCP registered', 'MCP 服务已登记'),
          onSuccess: () => {
            setDrawer(null);
            setForm((p) => ({ ...p, srvId: '', srvCmd: '' }));
            hubQ.refetch();
            mcpBudgetQ.refetch();
          },
        }),
    },
    mem: {
      title: tr(lang, 'Write Project Memory', '写入受控记忆'),
      submit: tr(lang, 'Save Note', '保存笔记'),
      fields: [
        ['memProject', tr(lang, 'Project Scope', '所属项目'), 'default', true, false],
        ['memSlug', 'Slug', 'decision-auth-flow', true, false],
        ['memTitle', tr(lang, 'Title', '标题'), 'Auth Contract', false, false],
        ['memContent', 'Markdown', '', true, true],
      ] as const,
      onSubmit: () =>
        form.memSlug.trim() && form.memContent.trim() && run(() => apiPost('/api/memory/write', { project: form.memProject.trim() || activeProject || 'default', slug: form.memSlug.trim(), title: form.memTitle.trim() || form.memSlug.trim(), content: form.memContent.trim(), trust_tier: 'observed' }), {
          key: 'mem',
          success: tr(lang, 'Memory saved', '项目记忆已写入'),
          onSuccess: () => {
            setDrawer(null);
            setForm((p) => ({ ...p, memSlug: '', memTitle: '', memContent: '' }));
            memQ.refetch();
            freshnessQ.refetch();
          },
        }),
    },
  };
  const activeDrawer = drawer ? drawerConfigs[drawer] : null;

  return (
    <div className="space-y-7">
      <div className="space-y-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{tr(lang, 'Usage, Tools & Settings', '用量、工具与设置')}</h1>
          <p className="text-[13px] text-[var(--text-muted)] mt-1">{tr(lang, 'Cost efficiency, MCP context footprint, skills parity, and project memory.', '查看费用节省、控制 MCP 工具膨胀、检查跨端规则对齐和项目记忆保鲜。')}</p>
        </div>
        <TabBar items={tabs} value={subTab} onChange={setSubTab} ariaLabel={tr(lang, 'Studio sections', '用量与设置子页签')} variant="underline" dataAttr="data-studio-tab" />
      </div>

      {subTab === 'cost' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <StatTile label={tr(lang, '7-Day Cache Saved', '近 7 天缓存已省')} value={`$${Number(totals.est_cache_savings_usd_7d ?? totals.cache_saved_usd_7d ?? 0).toFixed(2)}`} valueClass="text-[var(--status-ok)]" />
            <StatTile label={tr(lang, '7-Day Net API Spend', '近 7 天净消耗')} value={`$${Number(totals.est_cost_usd_7d || 0).toFixed(2)}`} />
            <StatTile label={tr(lang, 'Prompt Cache Hit Rate', '缓存命中率')} value={`${Number(totals.cache_hit_rate_pct || 0).toFixed(1)}%`} />
          </div>
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <Panel title={tr(lang, '7-Day Token Flow', '近 7 天 Token 流向与缓存节省')} className="xl:col-span-7">
              <LazyPane lang={lang} label={tr(lang, 'Token Flow', 'Token 流向图')}><EChartsPanel option={sankeyOption} theme={theme} height="260px" /></LazyPane>
            </Panel>
            <Panel title={tr(lang, 'Completion Rate by Assistant (%)', '各助手完成成功率')} className="xl:col-span-5">
              <LazyPane lang={lang} label={tr(lang, 'Completion Bar', '助手成功率图')}><EChartsPanel option={barOption} theme={theme} height="260px" /></LazyPane>
            </Panel>
          </div>
          <Panel title={tr(lang, 'Per-Batch Budget Guardrails', '单批成本硬封顶')} subtitle={tr(lang, 'Auto-pauses downstream spawns if a loop exceeds limits.', '防止死循环烧超额度，触达即停。')} right={<ActionButton variant="accent" size="md" icon={<Plus className="w-3.5 h-3.5" />} onClick={() => setDrawer('budget')}>{tr(lang, 'Set Limit', '设置上限')}</ActionButton>}>
            {(budgetsQ.data?.budgets || []).length === 0 ? (
              <EmptyState compact description={tr(lang, 'No per-batch budget limits set yet. Click "Set Limit" to enforce a hard token or USD ceiling on any batch.', '暂未设置单批成本上限。点击右上角“设置上限”即可对任意任务批次开启 Token / 美元硬封顶。')} />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                {(budgetsQ.data?.budgets || []).map((b) => (
                  <div key={b.batch_id} className="p-3.5 rounded-xl subtle-band flex items-center justify-between">
                    <div>
                      <div className="font-mono font-medium">{b.batch_id}</div>
                      <div className="text-[var(--text-muted)] tabular mt-0.5">{Number(b.spent_tokens || 0).toLocaleString()} / {b.max_tokens ? Number(b.max_tokens).toLocaleString() : tr(lang, 'unlimited', '不限')} tok | ${Number(b.spent_cost_usd || 0).toFixed(2)}</div>
                    </div>
                    <Badge tone={b.status === 'paused_budget' ? 'err' : 'ok'}>{b.status === 'paused_budget' ? tr(lang, 'Paused', '已触发封顶') : tr(lang, 'Active', '监控保护中')}</Badge>
                  </div>
                ))}
              </div>
            )}
          </Panel>
        </div>
      )}

      {subTab === 'mcp' && (
        <div className="space-y-5">
          {mcpBudget && (
            <div className={`p-4 rounded-2xl flex flex-wrap items-center justify-between gap-3 text-[13px] ${mcpBudget.option_paralysis_warning ? 'bg-[var(--status-warn-bg)] border border-[var(--status-warn)]/30' : 'paper-card'}`}>
              <div className="flex items-start gap-2.5">
                {mcpBudget.option_paralysis_warning && <AlertTriangle className="w-4 h-4 text-[var(--status-warn)] shrink-0 mt-0.5" />}
                <div>
                  <div className="font-semibold">{tr(lang, `${mcpBudget.total_active_tools} active MCP tools (~${mcpBudget.total_est_schema_tokens.toLocaleString()} tokens/turn)`, `当前已启用 ${mcpBudget.total_active_tools} 个 MCP 工具（每轮约占 ${mcpBudget.total_est_schema_tokens.toLocaleString()} Tokens）`)}</div>
                  <div className="text-xs text-[var(--text-secondary)] mt-0.5">{mcpBudget.recommended_action}</div>
                </div>
              </div>
              <Badge mono className="px-2.5 py-1 text-xs">{mcpBudget.total_active_tools} / {mcpBudget.option_paralysis_threshold}</Badge>
            </div>
          )}
          <Panel title={tr(lang, 'On-Demand Tool Search', '按需检索 MCP 工具')} right={<ActionButton variant="accent" size="md" icon={<Plus className="w-3.5 h-3.5" />} onClick={() => setDrawer('mcp')}>{tr(lang, 'Add MCP', '登记服务')}</ActionButton>} className="text-xs">
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              <input value={searchTool} onChange={(e) => setSearchTool(e.target.value)} placeholder={tr(lang, 'Search across registered MCP tools without loading everything...', '输入关键词查具体工具...')} className="bg-transparent outline-none w-full" />
            </div>
            {searchTool.trim().length > 0 && !toolsQ.isLoading && (toolsQ.data?.matches || []).length === 0 ? (
              <div className="p-3 rounded-xl subtle-band text-[var(--text-muted)]">{tr(lang, `No MCP tools matched "${searchTool.trim()}".`, `未找到匹配“${searchTool.trim()}”的 MCP 工具。`)}</div>
            ) : (toolsQ.data?.matches || []).length > 0 && (
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {(toolsQ.data?.matches || []).map((m, idx) => (
                  <div key={`${m.server}-${m.name}-${idx}`} className="p-2.5 rounded-xl subtle-band">
                    <div className="font-mono font-medium">{m.server} / {m.name}</div>
                    <div className="text-[var(--text-muted)] truncate mt-0.5">{m.description}</div>
                  </div>
                ))}
              </div>
            )}
          </Panel>
          <Panel padded={false} title={tr(lang, 'Connected MCP Fleet', '已连接的 MCP 服务清单')} right={<ActionButton variant="ghost" size="sm" icon={<RefreshCw className="w-3 h-3" />} onClick={() => run(() => apiPost('/api/mcp-hub/import', {}), { key: 'import-mcp', success: tr(lang, 'Local configs imported', '已扫描本机配置'), onSuccess: () => hubQ.refetch() })}>{tr(lang, 'Import Local', '扫描本机导入')}</ActionButton>}>
            <DataTable
              tableClass="text-xs"
              headers={[{ label: 'ID', className: 'px-5' }, { label: tr(lang, 'Transport', '传输方式') }, { label: tr(lang, 'Status', '状态') }, { label: tr(lang, 'Clients', '客户端对齐'), className: 'px-5' }]}
              isEmpty={(hubQ.data?.servers || []).length === 0}
              empty={tr(lang, 'No MCP servers registered yet. Click "Import Local" to scan client configs or "Add MCP" to register one.', '暂未登记任何 MCP 服务。点击“扫描本机导入”自动发现已有配置，或点击“登记服务”手动添加。')}
            >
              {(hubQ.data?.servers || []).map((s) => {
                const entries = Object.entries(s.client_presence || {});
                return (
                  <tr key={s.id} className="hover:bg-[var(--bg-hover)]">
                    <td className="py-3 px-5 font-mono font-medium">{s.id}</td>
                    <td className="py-3 px-3 font-mono text-[var(--text-secondary)]">{s.transport || 'stdio'}</td>
                    <td className="py-3 px-3"><Badge tone={statusTone(s.status || 'online')}>{formatStateLabel(lang, s.status || 'online')}</Badge></td>
                    <td className="py-3 px-5">
                      <div className="flex flex-wrap gap-1.5">
                        {entries.length > 0 ? entries.map(([k, v]) => (
                          <Badge key={k} tone={v === 'present' ? 'ok' : v === 'drifted' ? 'warn' : 'neutral'} mono>
                            {k}: {v === 'present' ? tr(lang, 'aligned', '已同步') : v === 'drifted' ? tr(lang, 'drifted', '版本有差异') : tr(lang, 'missing', '未配置')}
                          </Badge>
                        )) : <span className="text-[var(--text-muted)]">-</span>}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </DataTable>
          </Panel>
        </div>
      )}

      {subTab === 'skills' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <Panel title={tr(lang, 'Client Rule Files', '多客户端规范对齐')} right={<span className={`inline-flex items-center gap-1 text-xs font-medium ${parityQ.data?.in_sync ? 'text-[var(--status-ok)]' : 'text-[var(--status-warn)]'}`}><CheckCircle2 className="w-3.5 h-3.5" />{parityQ.data?.in_sync ? tr(lang, 'Aligned', '已对齐') : tr(lang, 'Check Missing', '部分待补齐')}</span>} className="xl:col-span-6 text-xs">
              {(parityQ.data?.files || []).length === 0 ? (
                <EmptyState compact description={tr(lang, 'No client rule files inspected yet for this workspace.', '当前工作区暂未扫描到客户端规范文件。')} />
              ) : (parityQ.data?.files || []).map((f) => (
                <div key={f.path} className="p-3 rounded-xl subtle-band flex items-center justify-between gap-2">
                  <span className="font-mono">{f.path}</span>
                  <span className="font-mono text-[var(--text-muted)]">{f.exists ? `${f.lines}L (${f.sha256})` : tr(lang, 'missing', '缺失')}</span>
                </div>
              ))}
            </Panel>
            <Panel title={tr(lang, 'Skills & Guides Map', '技能与经验导图')} className="xl:col-span-6">
              <LazyPane lang={lang} label={tr(lang, 'Skills Map', '技能导图')} height="280px"><MarkmapCard markdown={skillsMindmap} height="280px" /></LazyPane>
            </Panel>
          </div>
          <Panel title={tr(lang, 'Reusable Guides & Pointers', '跨项目可复用经验路标')} right={<input aria-label={tr(lang, 'Search reusable guides', '搜索可复用经验')} value={guideQ} onChange={(e) => setGuideQ(e.target.value)} placeholder={tr(lang, 'Search topic...', '搜索关键词...')} className="px-3 py-1.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-xs" />} className="text-xs">
            {(guidesQ.data?.matches || []).length === 0 ? (
              <EmptyState compact description={tr(lang, 'No matching reusable guides found.', '暂无匹配的可复用经验路标。')} />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {(guidesQ.data?.matches || []).map((g) => (
                  <div key={g.id} className="p-3.5 rounded-xl subtle-band space-y-1">
                    <div className="flex items-center justify-between gap-2 font-medium"><span>{g.name}</span><Badge>{g.topic}</Badge></div>
                    <p className="text-[var(--text-secondary)] leading-relaxed">{g.when_to_use}</p>
                    <div className="font-mono text-[11px] text-[var(--text-muted)] truncate">{g.path}</div>
                  </div>
                ))}
              </div>
            )}
          </Panel>
        </div>
      )}

      {subTab === 'system' && (
        <div className="space-y-5 text-xs">
          <Panel title={tr(lang, 'Project Memory & Freshness Check', '项目记忆与防过期巡检')} subtitle={tr(lang, `stale=${freshnessQ.data?.stale_count || 0} | speculative=${freshnessQ.data?.speculative_count || 0} | saved=${(memQ.data?.results || []).length}`, `过期 ${freshnessQ.data?.stale_count || 0} | 待验猜测 ${freshnessQ.data?.speculative_count || 0} | 已存笔记 ${(memQ.data?.results || []).length}`)} right={<ActionButton variant="accent" size="md" icon={<Plus className="w-3.5 h-3.5" />} onClick={() => setDrawer('mem')}>{tr(lang, 'Write Note', '记一条新记忆')}</ActionButton>}>
            {(freshnessQ.data?.notes || []).length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-60 overflow-y-auto">
                {(freshnessQ.data?.notes || []).map((n) => (
                  <div key={n.slug} className="p-3.5 rounded-xl subtle-band flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium truncate">{n.title || n.slug}</div>
                      <div className="font-mono text-[11px] text-[var(--text-muted)] mt-0.5">{tr(lang, 'tier', '层级')}={n.trust_tier}{n.missing_paths.length ? ` | ${tr(lang, 'missing', '缺失')}: ${n.missing_paths.join(', ')}` : ''}</div>
                    </div>
                    <Badge tone={n.freshness_status === 'fresh' ? 'ok' : 'warn'} className="shrink-0">{n.freshness_status}</Badge>
                  </div>
                ))}
              </div>
            )}
            <div className="pt-2 border-t border-[var(--border-hairline)] space-y-2">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">{tr(lang, 'Governed Memory Notes', '已归档受控记忆笔记')}</div>
              {(memQ.data?.results || []).length === 0 ? (
                <EmptyState compact description={tr(lang, 'No governed memory notes recorded yet. Click "Write Note" to persist durable decisions for all sessions.', '暂无受控记忆笔记。点击右上角“记一条新记忆”即可沉淀跨会话项目约定。')} />
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-56 overflow-y-auto">
                  {(memQ.data?.results || []).map((m) => (
                    <div key={m.slug} className="p-3 rounded-xl subtle-band space-y-1">
                      <div className="flex items-center justify-between gap-2"><span className="font-medium text-[var(--text-primary)] truncate">{m.title || m.slug}</span><Badge mono className="shrink-0">{m.trust_tier}</Badge></div>
                      <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2 whitespace-pre-wrap">{m.preview}</p>
                      <div className="text-[10px] font-mono text-[var(--text-muted)]">{m.slug} | {formatRelativeTime(lang, m.updated_at)}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Panel>

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <Panel title={tr(lang, 'Code Structure Search (ast-grep)', '结构化代码搜索')} className="xl:col-span-6">
              <form onSubmit={preventAnd(() => grepPattern.trim() && void run(() => apiPost('/api/toolkit/ast', { pattern: grepPattern.trim(), project_dir: projectDir || undefined }), { key: 'ast', onSuccess: (r) => setToolkitOut(JSON.stringify(r, null, 2)) }))} className="flex gap-2">
                <input value={grepPattern} onChange={(e) => setGrepPattern(e.target.value)} placeholder={tr(lang, 'Search pattern (e.g. handleV4Routes)...', '输入结构搜索词...')} className={`${INPUT_CLS} flex-1 font-mono`} />
                <ActionButton type="submit" variant="accent" size="md">{tr(lang, 'Search', '扫描')}</ActionButton>
              </form>
              {toolkitOut && <pre className="p-3 rounded-xl subtle-band font-mono text-[11px] max-h-56 overflow-auto">{toolkitOut}</pre>}
            </Panel>
            <Panel icon={<Activity className="w-4 h-4 text-[var(--status-ok)]" />} title={tr(lang, 'System Health & Recent Events', '本机自检与审计动态')} right={<span className="font-mono text-[var(--text-muted)]">{doctorQ.data?.overall || 'ok'}</span>} className="xl:col-span-6">
              <div className="space-y-1.5 max-h-56 overflow-y-auto">
                {(doctorQ.data?.checks || []).map((c) => (
                  <div key={c.id} className="p-2.5 rounded-lg subtle-band flex items-center justify-between gap-2"><span className="font-mono truncate">{c.id}: {c.detail}</span><span className="text-[var(--status-ok)] shrink-0">{c.status}</span></div>
                ))}
                {(eventsQ.data?.events || []).slice(0, 6).map((ev) => (
                  <div key={ev.id} className="px-2.5 py-1.5 hairline-b last:border-b-0 flex items-center justify-between font-mono text-[11px] text-[var(--text-muted)]"><span className="truncate">{ev.event_type} ({ev.actor})</span><span>{ev.created_at.slice(11, 19)}</span></div>
                ))}
              </div>
            </Panel>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <Panel
              data-testid="quality-evolution-panel"
              icon={<ShieldCheck className="w-4 h-4 text-[var(--status-ok)]" />}
              title={tr(lang, 'Deliverable Quality Gate & Self-Evolution', '交付质量门禁与系统自进化')}
              right={
                <>
                  <ActionButton variant="ghost" size="sm" data-action="run-self-analysis" onClick={() => run(() => apiPost('/api/system/evolve', { action: 'analyze', project_dir: projectDir || undefined }), { key: 'evolve', success: tr(lang, 'Self-evolution analysis updated', '自进化分析列表已更新'), onSuccess: () => evolveQ.refetch() })}>{tr(lang, 'Run Self-Analysis', '运行自省分析')}</ActionButton>
                  <ActionButton variant="accent" size="sm" data-action="run-quality-audit" busy={busyKey === 'quality'} onClick={() => run(() => apiPost<QualityAuditReport>('/api/quality/audit', { project_dir: projectDir || undefined, strict: true }), { key: 'quality', success: (res) => tr(lang, `Quality Audit: ${res.score}/100 (Grade ${res.grade})`, `严格质量审计完成：${res.score}/100 (${res.grade} 级)`), onSuccess: setQualityReport })}>
                    {busyKey === 'quality' ? tr(lang, 'Auditing...', '扫描中...') : tr(lang, 'Run Strict Quality Audit', '运行严格质量审计')}
                  </ActionButton>
                </>
              }
              className="xl:col-span-7"
            >
              {qualityReport && (
                <div className="p-3 rounded-xl subtle-band space-y-2" data-quality-grade={qualityReport.grade}>
                  <div className="flex items-center justify-between gap-2 font-mono">
                    <span className="font-semibold text-[var(--status-ok)]">{qualityReport.score}/100 (Grade {qualityReport.grade}) | {qualityReport.verdict}</span>
                    <span className="text-[var(--text-muted)]">{qualityReport.scanned_files} files</span>
                  </div>
                  <KeyValueGrid cols={4} items={[{ label: tr(lang, 'Engineering', '工程完整度'), value: qualityReport.dimensions.engineering_completeness.score }, { label: tr(lang, 'UI Anti-Slop', '界面规范'), value: qualityReport.dimensions.ui_anti_slop.score }, { label: tr(lang, 'Copy Craft', '文案质量'), value: qualityReport.dimensions.copy_humanizer.score }, { label: tr(lang, 'Receipts', '存证数'), value: qualityReport.dimensions.proof_and_review.recent_receipts_count }]} />
                </div>
              )}
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                <div className="font-mono text-[11px] text-[var(--text-muted)]">{tr(lang, `open=${evolveQ.data?.summary?.open_total || 0} | applied=${evolveQ.data?.summary?.applied_total || 0} | calibrated=${evolveQ.data?.summary?.calibrated_pairs || 0}`, `待优化 ${evolveQ.data?.summary?.open_total || 0} | 已应用 ${evolveQ.data?.summary?.applied_total || 0} | 已校准 ${evolveQ.data?.summary?.calibrated_pairs || 0}`)}</div>
                {(evolveQ.data?.items || []).length === 0 ? (
                  <EmptyState compact description={tr(lang, 'No self-evolution items queued yet. Click "Run Self-Analysis" to audit recent friction and telemetry.', '暂无待处理自进化建议。点击上方“运行自省分析”即可自动汇总近期摩擦与遥测改进项。')} />
                ) : (evolveQ.data?.items || []).slice(0, 5).map((item) => (
                  <div key={item.item_id} className="p-2.5 rounded-lg subtle-band flex items-center justify-between gap-2">
                    <div className="min-w-0"><div className="font-medium truncate">{item.title}</div><div className="font-mono text-[11px] text-[var(--text-muted)] truncate">{item.component || item.category}</div></div>
                    <Badge tone={item.status === 'applied' ? 'ok' : 'warn'} mono className="shrink-0">{formatStateLabel(lang, item.status)}</Badge>
                  </div>
                ))}
              </div>
            </Panel>

            <Panel data-testid="headroom-compressor-panel" icon={<Sparkles className="w-4 h-4 text-[var(--accent-primary)]" />} title={tr(lang, 'Headroom Context Compressor', '上下文降噪压缩器')} className="xl:col-span-5">
              <form onSubmit={preventAnd(() => compInput.trim() && void run(() => apiPost<CompressRes>('/api/context/compress', { text: compInput.trim(), mode: 'auto' }), { key: 'compress', onSuccess: setCompResult }))} className="space-y-2.5">
                <textarea rows={4} value={compInput} onChange={(e) => setCompInput(e.target.value)} placeholder={tr(lang, 'Paste noisy build logs or JSON array to fold before prompting...', '粘贴冗长终端日志或 JSON 数据，压降无用重复上下文...')} className={`${INPUT_CLS} font-mono`} />
                <ActionButton type="submit" variant="accent" size="md" busy={busyKey === 'compress'}>{busyKey === 'compress' ? tr(lang, 'Compressing...', '压缩中...') : tr(lang, 'Compress Payload', '折叠降噪')}</ActionButton>
              </form>
              {compResult && (
                <div className="space-y-1.5">
                  <div className="font-mono text-[11px] text-[var(--status-ok)]">mode={compResult.mode_used} | {compResult.original_chars} {'->'} {compResult.compressed_chars} chars ({compResult.saved_pct}% saved)</div>
                  <pre className="p-2.5 rounded-xl subtle-band font-mono text-[11px] max-h-36 overflow-auto whitespace-pre-wrap">{compResult.text}</pre>
                </div>
              )}
            </Panel>
          </div>
        </div>
      )}

      <DetailDrawer open={Boolean(activeDrawer)} title={activeDrawer?.title || ''} onClose={() => setDrawer(null)}>
        {activeDrawer && (
          <form onSubmit={preventAnd(() => void activeDrawer.onSubmit())} className="space-y-3.5 text-xs">
            {activeDrawer.fields.map(([key, label, placeholder, mono, multiline]) => (
              <Field key={key} label={label}>
                {multiline ? (
                  <textarea rows={5} value={form[key]} onChange={(e) => setField(key, e.target.value)} placeholder={placeholder} className={`${INPUT_CLS} ${mono ? 'font-mono' : ''}`} />
                ) : (
                  <input value={form[key]} onChange={(e) => setField(key, e.target.value)} placeholder={placeholder} className={`${INPUT_CLS} ${mono ? 'font-mono' : ''}`} />
                )}
              </Field>
            ))}
            <ActionButton type="submit" variant="accent" size="md" className="w-full py-2.5">{activeDrawer.submit}</ActionButton>
          </form>
        )}
      </DetailDrawer>
    </div>
  );
}
