// CollabHub v6.0 — AI Management Science (3->3,000 Agents), Zero-Trust Governance & GrokBot Ops View
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Cpu,
  Flame,
  Layers,
  PauseCircle,
  PlayCircle,
  Radio,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiGet, apiPost, isStaticDemoMode } from '../lib/api';
import { formatStateLabel, Lang, tr } from '../lib/i18n';

type SubTab = 'governance' | 'fleet' | 'arena' | 'grokops';

interface GovernanceViewProps {
  lang: Lang;
  theme: 'dark' | 'light';
}

interface ClusterRollup {
  cluster_key: string;
  total_workers: number;
  active_workers: number;
  idle_workers: number;
  paused_workers: number;
  error_workers: number;
  total_spent_usd: number;
  total_budget_usd: number;
  open_escalations: number;
}

function FleetClusterCanvas({ clusters, theme, lang }: { clusters: ClusterRollup[]; theme: 'dark' | 'light'; lang: Lang }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const w = Math.max(420, canvas.parentElement?.clientWidth || 640);
    const h = 156;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const isDark = theme === 'dark';
    const list = clusters.length > 0 ? clusters : [];
    if (list.length === 0) {
      ctx.fillStyle = isDark ? '#94a3b8' : '#64748b';
      ctx.font = '500 13px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        lang === 'zh'
          ? '当前暂无逻辑体集群 — 可通过 CLI / API 批量注册（最高 3,000）或打开 ?demo=1 预览全景'
          : 'No logical fleet clusters yet — register up to 3,000 workers via CLI/API or open ?demo=1',
        w / 2,
        h / 2,
      );
      return;
    }
    const total = Math.max(1, list.reduce((acc, c) => acc + Math.max(1, c.total_workers), 0));
    let x = 8;
    const availW = w - 16 - Math.max(0, list.length - 1) * 8;

    for (const c of list) {
      const cw = Math.max(82, Math.round((Math.max(1, c.total_workers) / total) * availW));
      const ratioActive = c.total_workers > 0 ? c.active_workers / c.total_workers : 0;
      const ratioIdle = c.total_workers > 0 ? c.idle_workers / c.total_workers : 0;
      const hasErr = c.error_workers > 0 || c.open_escalations > 0;

      ctx.fillStyle = isDark ? '#161b26' : '#ffffff';
      ctx.strokeStyle = hasErr ? (isDark ? '#fb7185' : '#e11d48') : (isDark ? '#2a3346' : '#cbd5e1');
      ctx.lineWidth = hasErr ? 1.8 : 1.1;
      ctx.beginPath();
      ctx.roundRect(x, 8, cw, h - 16, 10);
      ctx.fill();
      ctx.stroke();

      // Stacked status bar at bottom of cluster tile
      const barY = h - 30;
      const barW = Math.max(20, cw - 18);
      const actW = Math.round(barW * ratioActive);
      const idleW = Math.round(barW * ratioIdle);
      ctx.fillStyle = isDark ? '#38bdf8' : '#0ea5e9';
      ctx.fillRect(x + 9, barY, actW, 8);
      ctx.fillStyle = isDark ? '#34d399' : '#10b981';
      ctx.fillRect(x + 9 + actW, barY, idleW, 8);
      ctx.fillStyle = isDark ? '#475569' : '#cbd5e1';
      ctx.fillRect(x + 9 + actW + idleW, barY, Math.max(0, barW - actW - idleW), 8);

      ctx.fillStyle = isDark ? '#f1f5f9' : '#0f172a';
      ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText(c.cluster_key.slice(0, 18), x + 10, 30);

      ctx.fillStyle = isDark ? '#94a3b8' : '#475569';
      ctx.font = '500 11px ui-monospace, monospace';
      ctx.fillText(`${c.active_workers}/${c.total_workers} ${lang === 'zh' ? '活跃' : 'active'}`, x + 10, 50);
      ctx.fillText(`$${Number(c.total_spent_usd || 0).toFixed(2)} / $${Number(c.total_budget_usd || 0).toFixed(0)}`, x + 10, 68);
      if (c.open_escalations > 0) {
        ctx.fillStyle = isDark ? '#fb7185' : '#e11d48';
        ctx.fillText(`${c.open_escalations} ${lang === 'zh' ? '升级' : 'esc'}`, x + 10, 88);
      } else {
        ctx.fillStyle = isDark ? '#34d399' : '#059669';
        ctx.fillText(`0 ${lang === 'zh' ? '升级' : 'esc'}`, x + 10, 88);
      }

      x += cw + 8;
      if (x > w - 30) break;
    }
  }, [clusters, theme, lang]);

  return (
    <div className="w-full rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-hidden">
      <canvas ref={canvasRef} className="block w-full" />
    </div>
  );
}

function formatInstitutionTier(lang: Lang, tier: string): string {
  if (tier === 'L1_hard_constraint') return tr(lang, 'L1 Hard Constraint', 'L1 硬约束');
  if (tier === 'L2_automated_check') return tr(lang, 'L2 Automated Check', 'L2 自动校验');
  if (tier === 'L3_prose_rule') return tr(lang, 'L3 Prose Rule', 'L3 附理由规则');
  return tier;
}

function formatTaintSource(lang: Lang, source: string): string {
  if (source === 'trusted') return tr(lang, 'Trusted', '受信任');
  if (source === 'workspace_untrusted') return tr(lang, 'Workspace Untrusted', '工作区未信');
  if (source === 'external_untrusted') return tr(lang, 'External Untrusted', '外部不可信');
  return source;
}

export function GovernanceView({ lang, theme }: GovernanceViewProps) {
  const qc = useQueryClient();
  const isDemo = isStaticDemoMode();
  const demoGovHref = `/?demo=1&lang=${lang}#govern`;
  const [subTab, setSubTab] = useState<SubTab>('governance');
  const [instTitle, setInstTitle] = useState('');
  const [instTier, setInstTier] = useState<'L1_hard_constraint' | 'L2_automated_check' | 'L3_prose_rule'>('L2_automated_check');
  const [instRationale, setInstRationale] = useState('');
  const [taintInput, setTaintInput] = useState('');
  const [taintResult, setTaintResult] = useState<Record<string, unknown> | null>(null);

  const govQuery = useQuery({
    queryKey: ['v6-governance'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/v6/governance/overview'),
  });
  const escQuery = useQuery({
    queryKey: ['v6-escalations'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/v6/escalations'),
  });
  const instQuery = useQuery({
    queryKey: ['v6-institutions'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/v6/institutions'),
  });
  const fleetQuery = useQuery({
    queryKey: ['v6-fleet'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/v6/fleet/overview'),
    enabled: subTab === 'fleet' || subTab === 'governance',
  });
  const protoQuery = useQuery({
    queryKey: ['v6-protocols'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/v6/protocols'),
    enabled: subTab === 'fleet',
  });
  const arenaQuery = useQuery({
    queryKey: ['v6-arena'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/v6/arena'),
    enabled: subTab === 'arena',
  });
  const warRoomQuery = useQuery({
    queryKey: ['v6-war-rooms'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/v6/war-rooms'),
    enabled: subTab === 'grokops',
  });
  const routineQuery = useQuery({
    queryKey: ['v6-routines'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/v6/routines'),
    enabled: subTab === 'grokops',
  });
  const microappQuery = useQuery({
    queryKey: ['v6-microapps'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/v6/microapps'),
    enabled: subTab === 'grokops',
  });
  const finopsQuery = useQuery({
    queryKey: ['v6-finops'],
    queryFn: () => apiGet<Record<string, unknown>>('/api/v6/finops/cache-flamegraph'),
    enabled: subTab === 'grokops',
  });

  const gov = (govQuery.data || {}) as Record<string, unknown>;
  const esc = (escQuery.data || {}) as Record<string, unknown>;
  const inst = (instQuery.data || {}) as Record<string, unknown>;
  const fleet = (fleetQuery.data || {}) as Record<string, unknown>;
  const finops = (finopsQuery.data || {}) as Record<string, unknown>;

  const tierPolicy = (gov.tier_policy || gov.tier_config || {}) as Record<string, unknown>;
  const globalPause = (gov.global_pause || {}) as Record<string, unknown>;
  const escMetrics = (esc.metrics || gov.escalation_metrics || {}) as Record<string, unknown>;
  const activeTier = String(tierPolicy.tier || gov.active_tier || 'tier_1_fast_lane');
  const fleetPaused = Boolean(globalPause.paused ?? gov.fleet_paused);
  const charter = (Array.isArray(gov.charter_rules)
    ? gov.charter_rules
    : (Array.isArray(gov.charter) ? gov.charter : [])) as Array<Record<string, unknown>>;
  const clustersEsc = (Array.isArray(esc.clusters) ? esc.clusters : []) as Array<Record<string, unknown>>;
  const institutions = (Array.isArray(inst.institutions)
    ? inst.institutions
    : (Array.isArray(inst.items) ? inst.items : [])) as Array<Record<string, unknown>>;
  const fleetClusters = (Array.isArray(fleet.clusters) ? fleet.clusters : []) as ClusterRollup[];
  const rawTotals = (fleet.totals || {}) as Record<string, number>;
  const fleetTotals = {
    total_workers: Number(fleet.total_workers ?? rawTotals.total_workers ?? 0),
    active_workers: Number(fleet.active_workers ?? rawTotals.active_workers ?? 0),
    idle_workers: Number(fleet.idle_workers ?? rawTotals.idle_workers ?? 0),
    paused_workers: Number(fleet.paused_workers ?? rawTotals.paused_workers ?? 0),
    total_spent_usd: Number(fleet.total_spent_usd ?? rawTotals.total_spent_usd ?? 0),
    total_budget_usd: Number(fleet.total_budget_usd ?? rawTotals.total_budget_usd ?? 0),
    rational_idle_pct: Number(fleet.rational_idle_pct ?? rawTotals.rational_idle_pct ?? 0),
  };
  const tierAActive = Number(fleet.tier_a_physical_count ?? fleet.tier_a_active ?? 0);
  const tierACap = Number(fleet.tier_a_worktree_cap ?? fleet.tier_a_cap ?? 8);
  const tierBCap = Number(fleet.max_logical_fleet_size ?? fleet.tier_b_cap ?? 3000);
  const attentionLeverage = Number(escMetrics.attention_leverage ?? gov.attention_leverage ?? 0);
  const compressionRatio = Number(escMetrics.compression_ratio ?? esc.compression_ratio ?? gov.compression_ratio ?? 1);
  const openEscCount = Number(escMetrics.total_open ?? esc.total_open ?? 0);
  const openClusterCount = Number(escMetrics.distinct_open_clusters ?? esc.cluster_count ?? clustersEsc.length);
  const processTaxPct = Number(tierPolicy.max_process_tax_pct ?? gov.process_tax_pct ?? 15);
  const cacheHitPct = Number(finops.overall_cache_hit_rate_pct ?? finops.cache_hit_rate_pct ?? 0);
  const flameSegments = (Array.isArray(finops.flamegraph_segments)
    ? finops.flamegraph_segments
    : (Array.isArray(finops.segments) ? finops.segments : [])) as Array<Record<string, unknown>>;

  const invalidateV6 = () => {
    qc.invalidateQueries({ queryKey: ['v6-governance'] });
    qc.invalidateQueries({ queryKey: ['v6-escalations'] });
    qc.invalidateQueries({ queryKey: ['v6-institutions'] });
    qc.invalidateQueries({ queryKey: ['v6-fleet'] });
    qc.invalidateQueries({ queryKey: ['v6-arena'] });
    qc.invalidateQueries({ queryKey: ['v6-war-rooms'] });
    qc.invalidateQueries({ queryKey: ['v6-routines'] });
  };

  const handleTogglePause = async () => {
    try {
      await apiPost('/api/v6/governance/pause', {
        paused: !fleetPaused,
        reason: !fleetPaused ? 'Operator triggered Global Pause & Re-think' : 'Resumed by operator',
      });
      toast.success(!fleetPaused
        ? tr(lang, 'Global Fleet Paused for Re-think', '已触发全舰队急停重思')
        : tr(lang, 'Fleet Resumed', '全舰队已恢复运行'));
      invalidateV6();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const handleSelectTier = async (tier: string) => {
    try {
      await apiPost('/api/v6/governance/tier', { tier });
      toast.success(tr(lang, `Governance tier switched to ${tier}`, `已切换治理档位至 ${tier}`));
      invalidateV6();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const handleDecideCluster = async (clusterKey: string, decision: 'approve' | 'reject' | 'defer') => {
    try {
      await apiPost('/api/v6/escalations/decide', { cluster_key: clusterKey, decision, decided_by: 'operator' });
      toast.success(tr(lang, `Batch decision (${decision}) applied to ${clusterKey}`, `已对聚簇 ${clusterKey} 批量下发裁决 (${decision})`));
      invalidateV6();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const handleCompileInstitution = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!instTitle.trim() || !instRationale.trim()) {
      toast.error(tr(lang, 'Title and rationale are required (prevents rule rot)', '标题与保留理由均必填（防止文字规则腐化膨胀）'));
      return;
    }
    try {
      await apiPost('/api/v6/institutions/compile', {
        tier: instTier,
        title: instTitle.trim(),
        trigger_pattern: 'operator-compiled',
        executable_check: instTier === 'L1_hard_constraint' ? 'policy_gate.deny' : 'npm test',
        rationale: instRationale.trim(),
      });
      setInstTitle('');
      setInstRationale('');
      toast.success(tr(lang, 'Judgment compiled into reusable institution', '人工判断已编译为跨模型复利制度'));
      invalidateV6();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const handleTaintCheck = async () => {
    if (!taintInput.trim()) return;
    try {
      const res = await apiPost<Record<string, unknown>>('/api/v6/governance/taint-check', {
        content: taintInput,
        source_kind: 'external_untrusted',
      });
      setTaintResult(res);
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const handleTriggerRoutine = async (routineId: string) => {
    try {
      const res = await apiPost<Record<string, unknown>>('/api/v6/routines/trigger', { routine_id: routineId });
      toast.success((res.coalesced || res.status === 'coalesced')
        ? tr(lang, 'Routine coalesced inside dedup window (0 wasted tokens)', '触发已落入防抖窗口合并（0 浪费）')
        : tr(lang, 'Routine triggered within budget cap', '例程已在预算上限内触发'));
      invalidateV6();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto w-full px-4 sm:px-6 py-5 space-y-5">
      {/* Header + Progressive Governance Bar + Global Fleet Pause */}
      <div className="paper-card rounded-2xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-[var(--sky-accent)]" />
            <h1 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
              {tr(lang, 'AI Management & Zero-Trust Governance Core (3 to 3,000 Agents)', 'AI 管理学与零信任治理内核（3 → 3,000 Agent）')}
            </h1>
          </div>
          <p className="text-xs text-[var(--text-muted)] mt-1">
            {tr(
              lang,
              'Progressive 3-tier governance prevents process-tax bloat while compressing 1% escalation storms and compiling human judgment into executable invariants.',
              '渐进式三级治理化解小任务流程税悖论，并在大规模舰队下压缩 1% 升级风暴、将人工判断编译为跨模型可执行制度。',
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(['tier_1_fast_lane', 'tier_2_risk_gated', 'tier_3_org_scale'] as const).map((tier) => {
            const labels: Record<string, string> = {
              tier_1_fast_lane: tr(lang, 'Tier 1 (1-3 Fast)', '一级 (1-3 零仪式)'),
              tier_2_risk_gated: tr(lang, 'Tier 2 (4-30 Risk)', '二级 (4-30 风险分级)'),
              tier_3_org_scale: tr(lang, 'Tier 3 (30-3000 Org)', '三级 (30-3000 组织压缩)'),
            };
            const active = activeTier === tier;
            return (
              <button
                key={tier}
                type="button"
                onClick={() => handleSelectTier(tier)}
                className={
                  active
                    ? 'px-3 py-1.5 rounded-lg text-xs font-medium sky-btn'
                    : 'px-3 py-1.5 rounded-lg text-xs font-medium subtle-band border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }
              >
                {labels[tier]}
              </button>
            );
          })}
          <button
            type="button"
            onClick={handleTogglePause}
            className={
              fleetPaused
                ? 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white flex items-center gap-1.5'
                : 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 text-white flex items-center gap-1.5'
            }
          >
            {fleetPaused ? <PlayCircle className="w-3.5 h-3.5" /> : <PauseCircle className="w-3.5 h-3.5" />}
            {fleetPaused
              ? tr(lang, 'Resume Fleet', '恢复舰队')
              : tr(lang, 'Global Pause & Re-think', '全舰队急停重思')}
          </button>
        </div>
      </div>

      {/* Sub-navigation */}
      <div
        className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] pb-2.5"
        role="tablist"
        aria-label={tr(lang, 'AI Governance sections', 'AI 治理功能模块')}
      >
        {([
          { id: 'governance', icon: ShieldAlert, en: 'Governance & Institutions', zh: '宪法治理 / 升级压缩 / 制度编译' },
          { id: 'fleet', icon: Cpu, en: '3,000-Agent Fleet & ACP', zh: '3,000 逻辑体舰队与四协议' },
          { id: 'arena', icon: Scale, en: 'Blind Arena & Truth Ladder', zh: '盲测竞技场与真值天梯' },
          { id: 'grokops', icon: Flame, en: 'War Rooms, Routines & FinOps', zh: '作战室 / 例程 / 微应用 / 火焰图' },
        ] as const).map((tab) => {
          const Icon = tab.icon;
          const on = subTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => setSubTab(tab.id)}
              className={
                on
                  ? 'px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--bg-surface)] border border-[var(--border-strong)] text-[var(--text-primary)] flex items-center gap-1.5 shadow-xs'
                  : 'px-3 py-1.5 rounded-lg text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] flex items-center gap-1.5'
              }
            >
              <Icon className="w-3.5 h-3.5" />
              {tr(lang, tab.en, tab.zh)}
            </button>
          );
        })}
      </div>

      {/* TAB 1: AI Governance, 1% Escalation Storm Compression & 3-Tier Institution Compiler */}
      {subTab === 'governance' && (
        <div className="space-y-5">
          {/* Attention Budget KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {[
              { label: tr(lang, 'Attention Leverage', '人类注意力杠杆率'), val: `${attentionLeverage.toFixed(1)}x`, sub: tr(lang, 'Merged value / human decision', '每次人工拍板撬动的有效产出') },
              { label: tr(lang, 'Escalation Compression', '1% 升级风暴压缩比'), val: `${compressionRatio.toFixed(1)}x`, sub: tr(lang, `${openEscCount} alerts -> ${openClusterCount} clusters`, `${openEscCount} 条告警聚簇为 ${openClusterCount} 包`) },
              { label: tr(lang, 'Rational Idle Ratio', '合理空置率'), val: `${fleetTotals.rational_idle_pct.toFixed(1)}%`, sub: tr(lang, 'Idle beats token waste', '留白待命优于低效空烧 Token') },
              { label: tr(lang, 'Process-Tax Budget', '流程税预算上限'), val: `<=${processTaxPct.toFixed(0)}%`, sub: tr(lang, 'Tier 1 TFVA <= 90s guardrail', '一级档位首产物 <= 90s 硬红线') },
            ].map((k) => (
              <div key={k.label} className="paper-card rounded-xl p-4">
                <div className="text-[11px] font-medium text-[var(--text-muted)]">{k.label}</div>
                <div className="text-2xl font-semibold font-mono text-[var(--text-primary)] mt-1">{k.val}</div>
                <div className="text-[11px] text-[var(--text-secondary)] mt-1">{k.sub}</div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* 1% Escalation Storm Batch Decision Inbox */}
            <section className="paper-card rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-500" />
                  {tr(lang, 'Escalation Storm Batch Packets', '1% 升级风暴批量决策包')}
                </h2>
                <span className="text-[11px] font-mono text-[var(--text-muted)]">
                  {tr(lang, `${openEscCount} open / ${openClusterCount} clusters`, `${openEscCount} 待决 / ${openClusterCount} 聚簇`)}
                </span>
              </div>
              {clustersEsc.length === 0 ? (
                <div className="text-xs text-[var(--text-muted)] py-6 text-center">
                  {tr(lang, 'Zero pending escalation clusters. Fleet operating within charter.', '当前零待裁决升级聚簇，舰队全部运行在宪法边界内。')}
                </div>
              ) : (
                <div className="space-y-2.5">
                  {clustersEsc.map((c) => {
                    const key = String(c.cluster_key || '');
                    const sev = String(c.severity || 'medium');
                    return (
                      <div key={key} className="rounded-xl p-3 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-mono font-semibold text-[var(--text-primary)]">{key}</span>
                          <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)]">
                            {sev.toUpperCase()} | x{Number(c.count || 1)}
                          </span>
                        </div>
                        <p className="text-xs text-[var(--text-secondary)]">{String(c.sample_title || '')}</p>
                        <div className="flex items-center justify-between gap-2 pt-1">
                          <span className="text-[11px] font-mono text-[var(--text-muted)]">
                            {tr(lang, 'Source', '来源')}: {formatTaintSource(lang, String(c.taint_source || 'trusted'))}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button type="button" onClick={() => handleDecideCluster(key, 'approve')} className="px-2.5 py-1 rounded text-[11px] font-medium bg-emerald-600 text-white">
                              {tr(lang, 'Approve Batch', '批量批准')}
                            </button>
                            <button type="button" onClick={() => handleDecideCluster(key, 'reject')} className="px-2.5 py-1 rounded text-[11px] font-medium bg-rose-600 text-white">
                              {tr(lang, 'Reject Batch', '批量驳回')}
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Constitutional Never-Do Charter + CaMeL Taint Scanner */}
            <section className="paper-card rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-emerald-500" />
                  {tr(lang, 'Constitutional Never-Do Charter (Closed Rules)', '宪法级“永不允许”红线（不可覆盖）')}
                </h2>
                <span className="text-[11px] font-mono text-[var(--text-muted)]">
                  {tr(lang, `${charter.length} immutable`, `${charter.length} 条硬红线`)}
                </span>
              </div>
              <div className="space-y-2">
                {charter.map((r) => (
                  <div key={String(r.rule_id)} className="rounded-lg p-2.5 bg-[var(--bg-subtle)] border border-[var(--border-hairline)]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[var(--text-primary)]">{String(r.title || r.rule_id)}</span>
                      <span className="text-[10px] font-mono text-[var(--text-muted)] shrink-0">
                        {formatStateLabel(lang, String(r.enforcement || 'closed'))} | {tr(lang, 'hits', '拦截')} {Number(r.hit_count || 0)}
                      </span>
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">{String(r.rationale || '')}</p>
                  </div>
                ))}
              </div>
              <div className="pt-2 border-t border-[var(--border-hairline)] space-y-2">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                  {tr(lang, 'CaMeL Control/Data Taint Probe', 'CaMeL 数据/控制流污点检测器')}
                </div>
                <div className="flex gap-2">
                  <input
                    aria-label={tr(lang, 'External payload for taint probe', '污点检测输入文本')}
                    value={taintInput}
                    onChange={(e) => setTaintInput(e.target.value)}
                    placeholder={tr(lang, 'Paste external prompt/text to test taint separation...', '输入外部文本测试是否存在提示词注入控制流污点...')}
                    className="flex-1 px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[var(--text-primary)]"
                  />
                  <button type="button" onClick={handleTaintCheck} className="px-3 py-1.5 rounded-lg text-xs font-medium sky-btn">
                    {tr(lang, 'Scan', '检测')}
                  </button>
                </div>
                {taintResult && (
                  <div className="text-[11px] font-mono p-2.5 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-hairline)] space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className={taintResult.safe_for_control_plane ? 'text-[var(--status-ok)] font-semibold' : 'text-[var(--status-err)] font-semibold'}>
                        {taintResult.safe_for_control_plane
                          ? tr(lang, 'Control Plane: Safe', '控制面安全：放行')
                          : tr(lang, 'Control Plane: Blocked (Tainted)', '控制面阻断：不可信污点')}
                      </span>
                      <span className="text-[var(--text-muted)]">
                        {tr(lang, 'Level', '级别')}: {String(taintResult.taint_level || 'high_taint')}
                      </span>
                    </div>
                    {Array.isArray(taintResult.findings) && taintResult.findings.length > 0 ? (
                      <div className="text-[10px] text-[var(--status-err)] space-y-0.5">
                        {(taintResult.findings as Array<{ code?: string; severity?: string; detail?: string }>).map((f, idx) => (
                          <div key={idx}>[{String(f.severity || 'high')}] {String(f.code || 'taint')}: {String(f.detail || '')}</div>
                        ))}
                      </div>
                    ) : (
                      <div className="text-[10px] text-[var(--text-muted)]">
                        {tr(lang, '0 injection patterns matched (external data remains isolated from control plane).', '未匹配到注入特征（外部数据仍保持与控制面隔离）。')}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          </div>

          {/* 3-Tier Judgment-to-Institution Compiler */}
          <section className="paper-card rounded-2xl p-4 space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                <Layers className="w-4 h-4 text-[var(--sky-accent)]" />
                {tr(lang, '3-Tier Judgment-to-Institution Compiler (L1 Hard > L2 Test > L3 Prose+Rationale)', '判断三级编译器（L1 硬约束 > L2 自动测试 > L3 附理由规则）')}
              </h2>
              <span className="text-[11px] font-mono text-[var(--text-muted)]">
                {tr(lang, `${institutions.length} active institutions`, `${institutions.length} 条生效制度`)}
              </span>
            </div>
            <form onSubmit={handleCompileInstitution} className="grid grid-cols-1 md:grid-cols-12 gap-2">
              <select
                aria-label={tr(lang, 'Institution tier', '制度层级')}
                value={instTier}
                onChange={(e) => setInstTier(e.target.value as 'L1_hard_constraint' | 'L2_automated_check' | 'L3_prose_rule')}
                className="md:col-span-3 px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[var(--text-primary)]"
              >
                <option value="L1_hard_constraint">{tr(lang, 'L1 Hard Constraint', 'L1 硬约束 (阻断)')}</option>
                <option value="L2_automated_check">{tr(lang, 'L2 Automated Check', 'L2 自动校验 (测试)')}</option>
                <option value="L3_prose_rule">{tr(lang, 'L3 Prose Rule', 'L3 附理由规则 (约定)')}</option>
              </select>
              <input
                value={instTitle}
                onChange={(e) => setInstTitle(e.target.value)}
                placeholder={tr(lang, 'Institution invariant title...', '要固化的制度/约束标题...')}
                className="md:col-span-4 px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[var(--text-primary)]"
              />
              <input
                value={instRationale}
                onChange={(e) => setInstRationale(e.target.value)}
                placeholder={tr(lang, 'Mandatory rationale (cuts rule rot 99.3%)...', '必填保留理由（抑制规则膨胀 99.3%）...')}
                className="md:col-span-3 px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[var(--text-primary)]"
              />
              <button type="submit" className="md:col-span-2 px-3 py-1.5 rounded-lg text-xs font-medium sky-btn">
                {tr(lang, 'Compile', '编译制度')}
              </button>
            </form>
            {institutions.length === 0 ? (
              <div className="rounded-xl p-5 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-center text-xs text-[var(--text-muted)]">
                {tr(lang, 'No compiled institutions yet. Use the form above to codify recurring review judgments into executable L1/L2/L3 rules.', '暂未编译任何制度。在上方输入标题与理由即可将人工评审经验固化为可执行约束。')}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                {institutions.map((it) => (
                  <div key={String(it.institution_id)} className="rounded-xl p-3 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[var(--sky-accent)]">
                        {formatInstitutionTier(lang, String(it.tier))}
                      </span>
                      <span className="text-[10px] font-mono text-[var(--text-muted)]">
                        {tr(lang, 'hits', '命中')} {Number(it.hit_count || 0)} | {tr(lang, 'fp', '误报')} {Number(it.false_positive_count || 0)}
                      </span>
                    </div>
                    <div className="text-xs font-medium text-[var(--text-primary)]">{String(it.title)}</div>
                    <div className="text-[11px] text-[var(--text-muted)]">{String(it.rationale)}</div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: 3,000-Agent Hierarchical Fleet & 4-Protocol Convergence */}
      {subTab === 'fleet' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="paper-card rounded-xl p-4">
              <div className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Tier A Physical NTFS Worktrees', 'Tier A 本地物理 Worktree 池')}</div>
              <div className="text-2xl font-semibold font-mono text-[var(--text-primary)] mt-1">
                {tierAActive} / {tierACap}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-1">
                {tr(lang, 'Windows NTFS hard cap <= 16 (default 8)', 'Windows NTFS 物理安全上限 <= 16（默认 8）')}
              </div>
            </div>
            <div className="paper-card rounded-xl p-4">
              <div className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Tier B Logical / Remote Workers', 'Tier B 逻辑 / 队列 / 远程 API 池')}</div>
              <div className="text-2xl font-semibold font-mono text-[var(--text-primary)] mt-1">
                {fleetTotals.total_workers} / {tierBCap}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-1">
                {tr(lang, `${Number(fleetTotals.active_workers || 0)} active | ${Number(fleetTotals.idle_workers || 0)} idle | ${Number(fleetTotals.paused_workers || 0)} paused`, `活跃 ${Number(fleetTotals.active_workers || 0)} | 待命 ${Number(fleetTotals.idle_workers || 0)} | 暂停 ${Number(fleetTotals.paused_workers || 0)}`)}
              </div>
            </div>
            <div className="paper-card rounded-xl p-4">
              <div className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Monthly Fleet Spend / Cap', '舰队月度消耗 / 上限')}</div>
              <div className="text-2xl font-semibold font-mono text-[var(--text-primary)] mt-1">
                ${Number(fleetTotals.total_spent_usd || 0).toFixed(2)} / ${Number(fleetTotals.total_budget_usd || 0).toFixed(0)}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-1">
                {tr(lang, 'Auto-pause on budget breach + 409 atomic checkout', '超预算自动暂停 + Paperclip 409 原子检出')}
              </div>
            </div>
          </div>

          <section className="paper-card rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                {tr(lang, 'O(clusters) Canvas2D Hierarchical Fleet Rollup (1 Chief over 10-20 Specialists)', 'O(clusters) Canvas2D 分层舰队全景（1 主管 + 10-20 专家跨度）')}
              </h2>
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-mono text-[var(--text-muted)]">
                  {tr(lang, `${fleetClusters.length} clusters`, `${fleetClusters.length} 个集群`)}
                </span>
                {!isDemo && fleetClusters.length === 0 && (
                  <a
                    href={demoGovHref}
                    className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md sky-btn text-[11px] font-medium"
                  >
                    <span>{tr(lang, 'Open Interactive Demo (?demo=1)', '打开交互式示例 (?demo=1)')}</span>
                    <ArrowUpRight className="w-3 h-3" />
                  </a>
                )}
              </div>
            </div>
            <FleetClusterCanvas clusters={fleetClusters} theme={theme} lang={lang} />
          </section>

          <section className="paper-card rounded-2xl p-4 space-y-3">
            <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <Radio className="w-4 h-4 text-[var(--sky-accent)]" />
              {tr(lang, 'Zero-Dep 4-Protocol Convergence (ACP v1 + MCP + AG-UI + A2A)', '四协议零依赖收敛总线（ACP v1 + MCP + AG-UI + A2A）')}
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              {(() => {
                const raw = protoQuery.data?.standards;
                const list: Array<Record<string, unknown>> = Array.isArray(raw)
                  ? (raw as Array<Record<string, unknown>>)
                  : (raw && typeof raw === 'object'
                    ? Object.entries(raw as Record<string, Record<string, unknown>>).map(([k, v]) => ({ name: k.toUpperCase(), ...v }))
                    : []);
                return list.map((st, idx) => (
                  <div key={String(st.name || idx)} className="rounded-xl p-3 bg-[var(--bg-subtle)] border border-[var(--border-hairline)]">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-[var(--text-primary)]">{String(st.name || '')}</span>
                      <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400">
                        {formatStateLabel(lang, String(st.status || 'ready'))}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-[var(--text-muted)] mt-1">{String(st.version || st.protocol_version || '')}</div>
                    <div className="text-[11px] font-mono text-[var(--text-secondary)] mt-0.5 truncate">{String(st.endpoint || st.transport || '')}</div>
                  </div>
                ));
              })()}
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: Blind-Room Arena & 4-Tier Truth Ladder */}
      {subTab === 'arena' && (
        <div className="space-y-4">
          {((arenaQuery.data?.runs as Array<Record<string, unknown>> | undefined) || []).length === 0 ? (
            <section className="paper-card rounded-2xl p-6 text-center space-y-3">
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                {tr(lang, 'No Blind-Room Arena Runs Yet', '暂无盲测竞技场评估记录')}
              </div>
              <p className="text-xs text-[var(--text-muted)] max-w-lg mx-auto leading-relaxed">
                {tr(
                  lang,
                  'Blind-Room Arena isolates competing model families so candidates cannot copy each other, ranks them against T0 deterministic tests first, and caps review rounds to stop diminishing returns.',
                  '盲测竞技场隔离不同模型家族独立求解，优先采用 T0 确定性测试真值评分，并在收益递减时自动熔断评审轮次。',
                )}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <code className="text-[11px] font-mono px-2.5 py-1 rounded bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[var(--text-secondary)]">
                  collab-hub arena create --title &quot;...&quot;
                </code>
                {!isDemo && (
                  <a
                    href={demoGovHref}
                    className="btn-press inline-flex items-center gap-1 px-3 py-1.5 rounded-lg sky-btn text-xs font-medium"
                  >
                    <span>{tr(lang, 'Open Interactive Demo (?demo=1)', '打开交互式示例 (?demo=1)')}</span>
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </a>
                )}
              </div>
            </section>
          ) : ((arenaQuery.data?.runs as Array<Record<string, unknown>> | undefined) || []).map((run) => {
            const cands = (Array.isArray(run.candidates) ? run.candidates : []) as Array<Record<string, unknown>>;
            const rounds = (Array.isArray(run.review_rounds) ? run.review_rounds : []) as Array<Record<string, unknown>>;
            return (
              <section key={String(run.arena_id)} className="paper-card rounded-2xl p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-[var(--text-primary)]">{String(run.title)}</h2>
                    <p className="text-xs text-[var(--text-muted)] mt-0.5">{String(run.spec_summary)}</p>
                  </div>
                  <div className="flex items-center gap-2 text-[11px] font-mono">
                    <span className="px-2 py-0.5 rounded bg-[var(--bg-subtle)] border border-[var(--border-hairline)]">
                      {String(run.context_policy) === 'blind_isolated' ? tr(lang, 'Blind Isolated', '盲测隔离') : String(run.context_policy)}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-[var(--bg-subtle)] border border-[var(--border-hairline)]">
                      {tr(lang, 'Rounds', '轮次')} {Number(run.current_round || 0)}/{Number(run.max_review_rounds || 2)}
                    </span>
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                  {cands.map((c) => {
                    const isWinner = String(run.winner_candidate_id || '') === String(c.candidate_id || '');
                    return (
                      <div
                        key={String(c.candidate_id)}
                        className={
                          isWinner
                            ? 'rounded-xl p-3 bg-[var(--bg-subtle)] border-2 border-[var(--sky-accent)] space-y-1'
                            : 'rounded-xl p-3 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] space-y-1'
                        }
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold font-mono text-[var(--text-primary)]">
                            {String(c.agent)} ({String(c.family || tr(lang, 'isolated', '隔离'))})
                          </span>
                          <span className="text-xs font-mono font-semibold text-[var(--sky-accent)]">
                            {tr(lang, 'Truth Score', '真值分')} {Number(c.truth_score || 0)}
                          </span>
                        </div>
                        <p className="text-[11px] text-[var(--text-secondary)]">{String(c.summary || '')}</p>
                        <div className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                          <CheckCircle2 className="w-3 h-3" />
                          {c.t0_passed
                            ? tr(lang, 'T0 Deterministic Oracle Passed', 'T0 确定性测试已通过')
                            : tr(lang, 'Pending T0 Oracle', '待 T0 测试验证')}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {rounds.length > 0 && (
                  <div className="flex flex-wrap gap-2 pt-2 border-t border-[var(--border-hairline)]">
                    {rounds.map((r) => (
                      <div key={String(r.round)} className="text-[11px] font-mono px-2.5 py-1 rounded bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[var(--text-secondary)]">
                        {tr(
                          lang,
                          `Round ${Number(r.round)} (${String(r.reviewer)}): crit/high=${Number(r.critical_high_found || 0)} | ${String(r.breaker_status)}`,
                          `第 ${Number(r.round)} 轮 (${String(r.reviewer)}): 严重/高危=${Number(r.critical_high_found || 0)} | ${String(r.breaker_status)}`,
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* TAB 4: GrokBot Ops (War Rooms, Event-First Routines, Outcome Microapps) & Prompt Cache Flamegraph */}
      {subTab === 'grokops' && (
        <div className="space-y-4">
          {/* Prompt Cache Hit Flamegraph */}
          <section className="paper-card rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                <Flame className="w-4 h-4 text-amber-500" />
                {tr(lang, 'Prompt Cache Hit Flamegraph & Cost-per-Merged-Task FinOps', 'Prompt 缓存命中火焰图与有效合并成本 FinOps')}
              </h2>
              <div className="text-xs font-mono text-[var(--text-secondary)]">
                {tr(
                  lang,
                  `hit ${cacheHitPct.toFixed(1)}% | $${Number(finops.cost_per_merged_task_usd || 0).toFixed(2)}/merged | waste $${Number(finops.abandoned_worktree_waste_usd || 0).toFixed(2)}`,
                  `命中 ${cacheHitPct.toFixed(1)}% | 每次合入 $${Number(finops.cost_per_merged_task_usd || 0).toFixed(2)} | 废弃分支损耗 $${Number(finops.abandoned_worktree_waste_usd || 0).toFixed(2)}`,
                )}
              </div>
            </div>
            {flameSegments.length === 0 ? (
              <div className="rounded-xl p-5 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--text-muted)]">
                <span>
                  {tr(lang, 'No prompt cache telemetry captured yet. Complete a task or inspect the interactive sample mission.', '暂未采集到 Prompt 缓存分段数据，执行任务后将自动汇总，或直接预览示例数据。')}
                </span>
                {!isDemo && (
                  <a href={demoGovHref} className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md ghost-btn text-[11px] text-[var(--text-primary)]">
                    <span>{tr(lang, 'Open Interactive Demo (?demo=1)', '打开交互式示例 (?demo=1)')}</span>
                    <ArrowUpRight className="w-3 h-3 text-[var(--sky-accent)]" />
                  </a>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                {flameSegments.map((seg) => {
                  const segLabel = String(seg.label || seg.segment || 'segment');
                  const segPct = Number(seg.pct ?? seg.share_pct ?? 0);
                  const segCached = Boolean(seg.cached ?? seg.kind === 'cached');
                  return (
                    <div key={segLabel} className="space-y-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[var(--text-primary)] font-medium">{segLabel}</span>
                        <span className="font-mono text-[var(--text-muted)]">
                          {Number(seg.tokens || 0).toLocaleString()} tok ({segPct.toFixed(1)}%) | {segCached ? tr(lang, 'CACHED', '已缓存') : tr(lang, 'UNCACHED', '未缓存')}
                        </span>
                      </div>
                      <div className="h-2.5 w-full rounded bg-[var(--bg-subtle)] overflow-hidden">
                        <div
                          style={{ width: `${Math.max(4, Math.min(100, segPct))}%` }}
                          className={segCached ? 'h-full bg-emerald-500' : (seg.risk === 'warn' || seg.severity === 'warn' ? 'h-full bg-amber-500' : 'h-full bg-sky-500')}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* File-Handoff War Rooms */}
            <section className="paper-card rounded-2xl p-4 space-y-3">
              <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-[var(--sky-accent)]" />
                {tr(lang, 'File-Handoff War Rooms (Zero Group-Chat Token Burn)', '文件交接作战室（零群聊废话空烧）')}
              </h2>
              {((warRoomQuery.data?.war_rooms as Array<Record<string, unknown>> | undefined) || []).length === 0 ? (
                <div className="rounded-xl p-5 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] space-y-2 text-xs text-[var(--text-muted)]">
                  <p>{tr(lang, 'No active file-handoff war rooms yet. War rooms coordinate agents via SHA-256 artifact slots instead of noisy chat threads.', '暂无活跃文件交接作战室。作战室通过 SHA-256 产物槽位交接，避免群聊上下文膨胀。')}</p>
                  {!isDemo && (
                    <a href={demoGovHref} className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md ghost-btn text-[11px] text-[var(--text-primary)]">
                      <span>{tr(lang, 'Preview in Interactive Demo', '在交互示例中预览')}</span>
                      <ArrowUpRight className="w-3 h-3 text-[var(--sky-accent)]" />
                    </a>
                  )}
                </div>
              ) : ((warRoomQuery.data?.war_rooms as Array<Record<string, unknown>> | undefined) || []).map((wr) => (
                <div key={String(wr.war_room_id)} className="rounded-xl p-3 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">{String(wr.title)}</span>
                    <span className="text-[10px] font-mono text-[var(--text-muted)]">{String(wr.context_mode)}</span>
                  </div>
                  <div className="space-y-1">
                    {((Array.isArray(wr.artifacts) ? wr.artifacts : []) as Array<Record<string, string>>).map((a, i) => (
                      <div key={i} className="text-[11px] font-mono flex items-center justify-between text-[var(--text-secondary)]">
                        <span>[{a.slot}] {a.path}</span>
                        <span className="text-[var(--text-muted)]">{a.author} #{a.sha256}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </section>

            {/* Event-First Budgeted Routines */}
            <section className="paper-card rounded-2xl p-4 space-y-3">
              <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                <Zap className="w-4 h-4 text-amber-500" />
                {tr(lang, 'Event-First Budgeted Routines', '事件驱动预算例程（防轮询空烧）')}
              </h2>
              {((routineQuery.data?.routines as Array<Record<string, unknown>> | undefined) || []).length === 0 ? (
                <div className="rounded-xl p-5 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] space-y-2 text-xs text-[var(--text-muted)]">
                  <p>{tr(lang, 'No budgeted routines configured yet. Event-first routines coalesce bursts inside a dedup window and enforce strict USD caps.', '暂未配置事件驱动例程。预算例程可在防抖窗口内自动合并突发事件并限制美元上限。')}</p>
                  {!isDemo && (
                    <a href={demoGovHref} className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md ghost-btn text-[11px] text-[var(--text-primary)]">
                      <span>{tr(lang, 'Preview in Interactive Demo', '在交互示例中预览')}</span>
                      <ArrowUpRight className="w-3 h-3 text-[var(--sky-accent)]" />
                    </a>
                  )}
                </div>
              ) : ((routineQuery.data?.routines as Array<Record<string, unknown>> | undefined) || []).map((rt) => (
                <div key={String(rt.routine_id)} className="rounded-xl p-3 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[var(--text-primary)] truncate">{String(rt.title)}</div>
                    <div className="text-[11px] font-mono text-[var(--text-muted)]">
                      {String(rt.trigger_mode)} | ${Number(rt.spent_usd || 0).toFixed(2)}/${Number(rt.budget_cap_usd || 0).toFixed(2)} | {tr(lang, 'skipped', '合并跳过')} {Number(rt.coalesced_skips || 0)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleTriggerRoutine(String(rt.routine_id))}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-medium sky-btn shrink-0"
                  >
                    {tr(lang, 'Trigger', '触发')}
                  </button>
                </div>
              ))}
            </section>
          </div>

          {/* Outcome Microapps */}
          <section className="paper-card rounded-2xl p-4 space-y-3">
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              {tr(lang, 'Outcome Microapps & Declarative Data Spaces', '结果微应用与声明式数据空间')}
            </h2>
            {((microappQuery.data?.microapps as Array<Record<string, unknown>> | undefined) || []).length === 0 ? (
              <div className="rounded-xl p-5 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--text-muted)]">
                <span>
                  {tr(lang, 'No outcome microapps published yet. Publish declarative JSON tables from verification runs without arbitrary HTML/JS execution.', '暂无已发布的结果微应用。可通过声明式 JSON 表格直接展示验证结果，无需执行不安全脚本。')}
                </span>
                {!isDemo && (
                  <a href={demoGovHref} className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md ghost-btn text-[11px] text-[var(--text-primary)]">
                    <span>{tr(lang, 'Preview in Interactive Demo', '在交互示例中预览')}</span>
                    <ArrowUpRight className="w-3 h-3 text-[var(--sky-accent)]" />
                  </a>
                )}
              </div>
            ) : ((microappQuery.data?.microapps as Array<Record<string, unknown>> | undefined) || []).map((app) => {
              const schema = (app.schema || {}) as { columns?: string[] };
              const cols = Array.isArray(schema.columns) ? schema.columns : [];
              const rows = (Array.isArray(app.data) ? app.data : []) as Array<Record<string, unknown>>;
              return (
                <div key={String(app.app_id)} className="rounded-xl p-3 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] space-y-2 overflow-x-auto">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[var(--text-primary)]">{String(app.title)}</span>
                    <span className="text-[10px] font-mono text-[var(--text-muted)]">
                      {tr(lang, 'SOP', '规程')}: {String(app.source_sop || tr(lang, 'compiled', '已编译'))}
                    </span>
                  </div>
                  {cols.length > 0 && (
                    <table className="w-full text-left text-[11px] font-mono">
                      <thead>
                        <tr className="border-b border-[var(--border-hairline)] text-[var(--text-muted)]">
                          {cols.map((c) => <th key={c} className="py-1.5 pr-4 font-medium">{c}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((row, idx) => (
                          <tr key={idx} className="border-b border-[var(--border-hairline)]/60 text-[var(--text-primary)]">
                            {cols.map((c) => <td key={c} className="py-1.5 pr-4">{String(row[c] ?? '')}</td>)}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              );
            })}
          </section>
        </div>
      )}
    </div>
  );
}

export default GovernanceView;
