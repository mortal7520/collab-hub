import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowUpRight, CheckCircle2, Cpu, Flame, Layers, Network, PauseCircle, PlayCircle, Radio, Scale, ShieldAlert, ShieldCheck, Sparkles, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { SwarmBoardPanel } from '../components/SwarmBoardPanel';
import { ActionButton, Badge, EmptyState, Panel, StatTile, TabBar } from '../components/ui';
import { apiPost, isStaticDemoMode } from '../lib/api';
import { useApiAction, usePollingResource } from '../lib/hooks';
import { formatStateLabel, type Lang, tr } from '../lib/i18n';

type SubTab = 'governance' | 'fleet' | 'arena' | 'grokops' | 'swarm';
type Dict = Record<string, unknown>;
type InstTier = 'L1_hard_constraint' | 'L2_automated_check' | 'L3_prose_rule';

interface ClusterRollup {
  cluster_key: string; total_workers: number; active_workers: number; idle_workers: number;
  paused_workers: number; error_workers: number; total_spent_usd: number; total_budget_usd: number; open_escalations: number;
}

function FleetClusterCanvas({ clusters, theme, lang }: { clusters: ClusterRollup[]; theme: 'dark' | 'light'; lang: Lang }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = ref.current;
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

    const dk = theme === 'dark';
    const pal = dk
      ? { bg: '#161b26', err: '#fb7185', border: '#2a3346', sky: '#38bdf8', ok: '#34d399', mute: '#475569', fg: '#f1f5f9', sub: '#94a3b8' }
      : { bg: '#ffffff', err: '#e11d48', border: '#cbd5e1', sky: '#0ea5e9', ok: '#10b981', mute: '#cbd5e1', fg: '#0f172a', sub: '#475569' };

    if (clusters.length === 0) {
      ctx.fillStyle = pal.sub;
      ctx.font = '500 13px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(tr(lang, 'No logical fleet clusters yet — register up to 3,000 workers via CLI/API or open ?demo=1', '当前暂无逻辑体集群 — 可通过 CLI / API 批量注册（最高 3,000）或打开 ?demo=1 预览全景'), w / 2, h / 2);
      return;
    }

    const total = Math.max(1, clusters.reduce((s, c) => s + Math.max(1, c.total_workers), 0));
    const availW = w - 16 - Math.max(0, clusters.length - 1) * 8;
    let x = 8;
    for (const c of clusters) {
      const cw = Math.max(82, Math.round((Math.max(1, c.total_workers) / total) * availW));
      const hasErr = c.error_workers > 0 || c.open_escalations > 0;
      ctx.fillStyle = pal.bg;
      ctx.strokeStyle = hasErr ? pal.err : pal.border;
      ctx.lineWidth = hasErr ? 1.8 : 1.1;
      ctx.beginPath();
      ctx.roundRect(x, 8, cw, h - 16, 10);
      ctx.fill();
      ctx.stroke();

      const barW = Math.max(20, cw - 18);
      const actW = Math.round(barW * (c.total_workers > 0 ? c.active_workers / c.total_workers : 0));
      const idleW = Math.round(barW * (c.total_workers > 0 ? c.idle_workers / c.total_workers : 0));
      for (const [ox, sw, fill] of [[0, actW, pal.sky], [actW, idleW, pal.ok], [actW + idleW, Math.max(0, barW - actW - idleW), pal.mute]] as const) {
        ctx.fillStyle = fill;
        ctx.fillRect(x + 9 + ox, h - 30, sw, 8);
      }

      ctx.fillStyle = pal.fg;
      ctx.font = '600 12px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText(c.cluster_key.slice(0, 18), x + 10, 30);
      ctx.fillStyle = pal.sub;
      ctx.font = '500 11px ui-monospace, monospace';
      ctx.fillText(`${c.active_workers}/${c.total_workers} ${tr(lang, 'active', '活跃')}`, x + 10, 50);
      ctx.fillText(`$${Number(c.total_spent_usd || 0).toFixed(2)} / $${Number(c.total_budget_usd || 0).toFixed(0)}`, x + 10, 68);
      ctx.fillStyle = c.open_escalations > 0 ? pal.err : pal.ok;
      ctx.fillText(`${c.open_escalations} ${tr(lang, 'esc', '升级')}`, x + 10, 88);
      x += cw + 8;
      if (x > w - 30) break;
    }
  }, [clusters, theme, lang]);

  return (
    <div className="w-full rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-hidden">
      <canvas ref={ref} className="block w-full" />
    </div>
  );
}

const INST_TIERS: Record<string, [string, string]> = {
  L1_hard_constraint: ['L1 Hard Constraint', 'L1 硬约束'],
  L2_automated_check: ['L2 Automated Check', 'L2 自动校验'],
  L3_prose_rule: ['L3 Prose Rule', 'L3 附理由规则'],
};
const TAINT_SOURCES: Record<string, [string, string]> = {
  trusted: ['Trusted', '受信任'],
  workspace_untrusted: ['Workspace Untrusted', '工作区未信'],
  external_untrusted: ['External Untrusted', '外部不可信'],
};
const V6_KEYS = ['v6-governance', 'v6-escalations', 'v6-institutions', 'v6-fleet', 'v6-arena', 'v6-war-rooms', 'v6-routines'];
const asList = (v: unknown) => (Array.isArray(v) ? (v as Dict[]) : []);
const num = (a: unknown, b?: unknown, d = 0) => Number(a ?? b ?? d);
const BOX = 'rounded-xl p-3 bg-[var(--bg-subtle)] border border-[var(--border-hairline)]';
const INP = 'px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[var(--text-primary)]';

export function GovernanceView({ lang, theme }: { lang: Lang; theme: 'dark' | 'light' }) {
  const qc = useQueryClient();
  const demoHref = isStaticDemoMode() ? undefined : `/?demo=1&lang=${lang}#govern`;
  const demoLabel = tr(lang, 'Open Interactive Demo (?demo=1)', '打开交互式示例 (?demo=1)');
  const previewLabel = tr(lang, 'Preview in Interactive Demo', '在交互示例中预览');
  const { run } = useApiAction();

  const [subTab, setSubTab] = useState<SubTab>('governance');
  const [instForm, setInstForm] = useState<{ tier: InstTier; title: string; rationale: string }>({ tier: 'L2_automated_check', title: '', rationale: '' });
  const [taintInput, setTaintInput] = useState('');
  const [taintResult, setTaintResult] = useState<Dict | null>(null);

  const govQ = usePollingResource<Dict>(['v6-governance'], '/api/v6/governance/overview');
  const escQ = usePollingResource<Dict>(['v6-escalations'], '/api/v6/escalations');
  const instQ = usePollingResource<Dict>(['v6-institutions'], '/api/v6/institutions');
  const fleetQ = usePollingResource<Dict>(['v6-fleet'], '/api/v6/fleet/overview', { enabled: subTab === 'fleet' || subTab === 'governance' });
  const protoQ = usePollingResource<Dict>(['v6-protocols'], '/api/v6/protocols', { enabled: subTab === 'fleet' });
  const arenaQ = usePollingResource<Dict>(['v6-arena'], '/api/v6/arena', { enabled: subTab === 'arena' });
  const warRoomQ = usePollingResource<Dict>(['v6-war-rooms'], '/api/v6/war-rooms', { enabled: subTab === 'grokops' });
  const routineQ = usePollingResource<Dict>(['v6-routines'], '/api/v6/routines', { enabled: subTab === 'grokops' });
  const microappQ = usePollingResource<Dict>(['v6-microapps'], '/api/v6/microapps', { enabled: subTab === 'grokops' });
  const finopsQ = usePollingResource<Dict>(['v6-finops'], '/api/v6/finops/cache-flamegraph', { enabled: subTab === 'grokops' });

  const [gov, esc, inst, fleet, finops] = [govQ.data || {}, escQ.data || {}, instQ.data || {}, fleetQ.data || {}, finopsQ.data || {}];
  const tierPolicy = (gov.tier_policy || gov.tier_config || {}) as Dict;
  const globalPause = (gov.global_pause || {}) as Dict;
  const escMetrics = (esc.metrics || gov.escalation_metrics || {}) as Dict;
  const activeTier = String(tierPolicy.tier || gov.active_tier || 'tier_1_fast_lane');
  const fleetPaused = Boolean(globalPause.paused ?? gov.fleet_paused);
  const [charter, clustersEsc, institutions] = [asList(gov.charter_rules ?? gov.charter), asList(esc.clusters), asList(inst.institutions ?? inst.items)];
  const fleetClusters = asList(fleet.clusters) as unknown as ClusterRollup[];
  const rawT = (fleet.totals || {}) as Record<string, number>;
  const fm = (k: string) => num(fleet[k], rawT[k]);
  const openEsc = num(escMetrics.total_open, esc.total_open);
  const openClusters = num(escMetrics.distinct_open_clusters, esc.cluster_count, clustersEsc.length);
  const flameSegments = asList(finops.flamegraph_segments ?? finops.segments);
  const rawStd = protoQ.data?.standards;
  const standardsList: Dict[] = Array.isArray(rawStd) ? (rawStd as Dict[]) : rawStd && typeof rawStd === 'object' ? Object.entries(rawStd as Record<string, Dict>).map(([k, v]) => ({ name: k.toUpperCase(), ...v })) : [];

  const v6Post = (url: string, body: Dict, success: string | ((r: Dict) => string), onExtra?: (r: Dict) => void) =>
    run(() => apiPost<Dict>(url, body), {
      key: url,
      success,
      onSuccess: (r) => {
        onExtra?.(r);
        V6_KEYS.forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
      },
    });

  const handleCompile = (e: React.FormEvent) => {
    e.preventDefault();
    if (!instForm.title.trim() || !instForm.rationale.trim()) {
      toast.error(tr(lang, 'Title and rationale are required (prevents rule rot)', '标题与保留理由均必填（防止文字规则腐化膨胀）'));
      return;
    }
    void v6Post(
      '/api/v6/institutions/compile',
      { tier: instForm.tier, title: instForm.title.trim(), trigger_pattern: 'operator-compiled', executable_check: instForm.tier === 'L1_hard_constraint' ? 'policy_gate.deny' : 'npm test', rationale: instForm.rationale.trim() },
      tr(lang, 'Judgment compiled into reusable institution', '人工判断已编译为跨模型复利制度'),
      () => setInstForm((p) => ({ ...p, title: '', rationale: '' })),
    );
  };

  const tabs = [
    { id: 'governance' as SubTab, icon: ShieldAlert, label: tr(lang, 'Governance & Institutions', '宪法治理 / 升级压缩 / 制度编译') },
    { id: 'fleet' as SubTab, icon: Cpu, label: tr(lang, '3,000-Agent Fleet & ACP', '3,000 逻辑体舰队与四协议') },
    { id: 'arena' as SubTab, icon: Scale, label: tr(lang, 'Blind Arena & Truth Ladder', '盲测竞技场与真值天梯') },
    { id: 'grokops' as SubTab, icon: Flame, label: tr(lang, 'War Rooms, Routines & FinOps', '作战室 / 例程 / 微应用 / 火焰图') },
    { id: 'swarm' as SubTab, icon: Network, label: tr(lang, 'Swarm Cortex & Board', '蜂群中枢与协作看板') },
  ];

  const kpiRow = (cols: string, items: Array<[string, string, string]>) => (
    <div className={`grid ${cols} gap-3`}>
      {items.map(([label, value, sub]) => <StatTile key={label} label={label} value={value} sub={sub} />)}
    </div>
  );

  return (
    <div className="max-w-[1440px] mx-auto w-full px-4 sm:px-6 py-5 space-y-5">
      <div className="paper-card rounded-2xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-[var(--sky-accent)]" />
            <h1 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">{tr(lang, 'AI Management & Zero-Trust Governance Core (3 to 3,000 Agents)', 'AI 管理学与零信任治理内核（3 → 3,000 Agent）')}</h1>
          </div>
          <p className="text-xs text-[var(--text-muted)] mt-1">{tr(lang, 'Progressive 3-tier governance prevents process-tax bloat while compressing 1% escalation storms and compiling human judgment into executable invariants.', '渐进式三级治理化解小任务流程税悖论，并在大规模舰队下压缩 1% 升级风暴、将人工判断编译为跨模型可执行制度。')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {([['tier_1_fast_lane', tr(lang, 'Tier 1 (1-3 Fast)', '一级 (1-3 零仪式)')], ['tier_2_risk_gated', tr(lang, 'Tier 2 (4-30 Risk)', '二级 (4-30 风险分级)')], ['tier_3_org_scale', tr(lang, 'Tier 3 (30-3000 Org)', '三级 (30-3000 组织压缩)')]] as const).map(([tier, label]) => (
            <ActionButton key={tier} variant={activeTier === tier ? 'sky' : 'ghost'} size="sm" onClick={() => v6Post('/api/v6/governance/tier', { tier }, tr(lang, `Governance tier switched to ${tier}`, `已切换治理档位至 ${tier}`))}>{label}</ActionButton>
          ))}
          <ActionButton variant={fleetPaused ? 'emerald' : 'rose'} size="sm" icon={fleetPaused ? <PlayCircle className="w-3.5 h-3.5" /> : <PauseCircle className="w-3.5 h-3.5" />} onClick={() => v6Post('/api/v6/governance/pause', { paused: !fleetPaused, reason: !fleetPaused ? 'Operator triggered Global Pause & Re-think' : 'Resumed by operator' }, !fleetPaused ? tr(lang, 'Global Fleet Paused for Re-think', '已触发全舰队急停重思') : tr(lang, 'Fleet Resumed', '全舰队已恢复运行'))}>
            {fleetPaused ? tr(lang, 'Resume Fleet', '恢复舰队') : tr(lang, 'Global Pause & Re-think', '全舰队急停重思')}
          </ActionButton>
        </div>
      </div>

      <TabBar items={tabs} value={subTab} onChange={setSubTab} ariaLabel={tr(lang, 'AI Governance sections', 'AI 治理功能模块')} variant="pills" />

      {subTab === 'governance' && (
        <div className="space-y-5">
          {kpiRow('grid-cols-2 lg:grid-cols-4', [
            [tr(lang, 'Attention Leverage', '人类注意力杠杆率'), `${num(escMetrics.attention_leverage, gov.attention_leverage).toFixed(1)}x`, tr(lang, 'Merged value / human decision', '每次人工拍板撬动的有效产出')],
            [tr(lang, 'Escalation Compression', '1% 升级风暴压缩比'), `${num(escMetrics.compression_ratio ?? esc.compression_ratio, gov.compression_ratio, 1).toFixed(1)}x`, tr(lang, `${openEsc} alerts -> ${openClusters} clusters`, `${openEsc} 条告警聚簇为 ${openClusters} 包`)],
            [tr(lang, 'Rational Idle Ratio', '合理空置率'), `${fm('rational_idle_pct').toFixed(1)}%`, tr(lang, 'Idle beats token waste', '留白待命优于低效空烧 Token')],
            [tr(lang, 'Process-Tax Budget', '流程税预算上限'), `<=${num(tierPolicy.max_process_tax_pct, gov.process_tax_pct, 15).toFixed(0)}%`, tr(lang, 'Tier 1 TFVA <= 90s guardrail', '一级档位首产物 <= 90s 硬红线')],
          ])}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Panel icon={<AlertTriangle className="w-4 h-4 text-amber-500" />} title={tr(lang, 'Escalation Storm Batch Packets', '1% 升级风暴批量决策包')} right={<span className="text-[11px] font-mono text-[var(--text-muted)]">{tr(lang, `${openEsc} open / ${openClusters} clusters`, `${openEsc} 待决 / ${openClusters} 聚簇`)}</span>}>
              {clustersEsc.length === 0 ? (
                <EmptyState compact description={tr(lang, 'Zero pending escalation clusters. Fleet operating within charter.', '当前零待裁决升级聚簇，舰队全部运行在宪法边界内。')} />
              ) : (
                <div className="space-y-2.5">
                  {clustersEsc.map((c) => {
                    const key = String(c.cluster_key || '');
                    const src = String(c.taint_source || 'trusted');
                    return (
                      <div key={key} className={`${BOX} space-y-2`}>
                        <div className="flex items-center justify-between gap-2"><span className="text-xs font-mono font-semibold text-[var(--text-primary)]">{key}</span><Badge mono>{String(c.severity || 'medium').toUpperCase()} | x{Number(c.count || 1)}</Badge></div>
                        <p className="text-xs text-[var(--text-secondary)]">{String(c.sample_title || '')}</p>
                        <div className="flex items-center justify-between gap-2 pt-1">
                          <span className="text-[11px] font-mono text-[var(--text-muted)]">{tr(lang, 'Source', '来源')}: {TAINT_SOURCES[src] ? tr(lang, TAINT_SOURCES[src][0], TAINT_SOURCES[src][1]) : src}</span>
                          <div className="flex items-center gap-1.5">
                            <ActionButton variant="emerald" size="xs" onClick={() => v6Post('/api/v6/escalations/decide', { cluster_key: key, decision: 'approve', decided_by: 'operator' }, tr(lang, `Batch decision (approve) applied to ${key}`, `已对聚簇 ${key} 批量下发裁决 (approve)`))}>{tr(lang, 'Approve Batch', '批量批准')}</ActionButton>
                            <ActionButton variant="rose" size="xs" onClick={() => v6Post('/api/v6/escalations/decide', { cluster_key: key, decision: 'reject', decided_by: 'operator' }, tr(lang, `Batch decision (reject) applied to ${key}`, `已对聚簇 ${key} 批量下发裁决 (reject)`))}>{tr(lang, 'Reject Batch', '批量驳回')}</ActionButton>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </Panel>

            <Panel icon={<ShieldCheck className="w-4 h-4 text-emerald-500" />} title={tr(lang, 'Constitutional Never-Do Charter (Closed Rules)', '宪法级“永不允许”红线（不可覆盖）')} right={<span className="text-[11px] font-mono text-[var(--text-muted)]">{tr(lang, `${charter.length} immutable`, `${charter.length} 条硬红线`)}</span>}>
              <div className="space-y-2">
                {charter.map((r) => (
                  <div key={String(r.rule_id)} className="rounded-lg p-2.5 bg-[var(--bg-subtle)] border border-[var(--border-hairline)]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[var(--text-primary)]">{String(r.title || r.rule_id)}</span>
                      <span className="text-[10px] font-mono text-[var(--text-muted)] shrink-0">{formatStateLabel(lang, String(r.enforcement || 'closed'))} | {tr(lang, 'hits', '拦截')} {Number(r.hit_count || 0)}</span>
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">{String(r.rationale || '')}</p>
                  </div>
                ))}
              </div>
              <div className="pt-2 border-t border-[var(--border-hairline)] space-y-2">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">{tr(lang, 'CaMeL Control/Data Taint Probe', 'CaMeL 数据/控制流污点检测器')}</div>
                <div className="flex gap-2">
                  <input aria-label={tr(lang, 'External payload for taint probe', '污点检测输入文本')} value={taintInput} onChange={(e) => setTaintInput(e.target.value)} placeholder={tr(lang, 'Paste external prompt/text to test taint separation...', '输入外部文本测试是否存在提示词注入控制流污点...')} className={`flex-1 ${INP}`} />
                  <ActionButton variant="sky" size="sm" onClick={() => taintInput.trim() && run(() => apiPost<Dict>('/api/v6/governance/taint-check', { content: taintInput, source_kind: 'external_untrusted' }), { key: 'taint', onSuccess: setTaintResult })}>{tr(lang, 'Scan', '检测')}</ActionButton>
                </div>
                {taintResult && (
                  <div className="text-[11px] font-mono p-2.5 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-hairline)] space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className={taintResult.safe_for_control_plane ? 'text-[var(--status-ok)] font-semibold' : 'text-[var(--status-err)] font-semibold'}>
                        {taintResult.safe_for_control_plane ? tr(lang, 'Control Plane: Safe', '控制面安全：放行') : tr(lang, 'Control Plane: Blocked (Tainted)', '控制面阻断：不可信污点')}
                      </span>
                      <span className="text-[var(--text-muted)]">{tr(lang, 'Level', '级别')}: {String(taintResult.taint_level || 'high_taint')}</span>
                    </div>
                    {asList(taintResult.findings).length > 0 ? (
                      <div className="text-[10px] text-[var(--status-err)] space-y-0.5">
                        {asList(taintResult.findings).map((f, idx) => <div key={idx}>[{String(f.severity || 'high')}] {String(f.code || 'taint')}: {String(f.detail || '')}</div>)}
                      </div>
                    ) : <div className="text-[10px] text-[var(--text-muted)]">{tr(lang, '0 injection patterns matched (external data remains isolated from control plane).', '未匹配到注入特征（外部数据仍保持与控制面隔离）。')}</div>}
                  </div>
                )}
              </div>
            </Panel>
          </div>

          <Panel icon={<Layers className="w-4 h-4 text-[var(--sky-accent)]" />} title={tr(lang, '3-Tier Judgment-to-Institution Compiler (L1 Hard > L2 Test > L3 Prose+Rationale)', '判断三级编译器（L1 硬约束 > L2 自动测试 > L3 附理由规则）')} right={<span className="text-[11px] font-mono text-[var(--text-muted)]">{tr(lang, `${institutions.length} active institutions`, `${institutions.length} 条生效制度`)}</span>}>
            <form onSubmit={handleCompile} className="grid grid-cols-1 md:grid-cols-12 gap-2">
              <select aria-label={tr(lang, 'Institution tier', '制度层级')} value={instForm.tier} onChange={(e) => setInstForm((p) => ({ ...p, tier: e.target.value as InstTier }))} className={`md:col-span-3 ${INP}`}>
                <option value="L1_hard_constraint">{tr(lang, 'L1 Hard Constraint', 'L1 硬约束 (阻断)')}</option>
                <option value="L2_automated_check">{tr(lang, 'L2 Automated Check', 'L2 自动校验 (测试)')}</option>
                <option value="L3_prose_rule">{tr(lang, 'L3 Prose Rule', 'L3 附理由规则 (约定)')}</option>
              </select>
              <input value={instForm.title} onChange={(e) => setInstForm((p) => ({ ...p, title: e.target.value }))} placeholder={tr(lang, 'Institution invariant title...', '要固化的制度/约束标题...')} className={`md:col-span-4 ${INP}`} />
              <input value={instForm.rationale} onChange={(e) => setInstForm((p) => ({ ...p, rationale: e.target.value }))} placeholder={tr(lang, 'Mandatory rationale (cuts rule rot 99.3%)...', '必填保留理由（抑制规则膨胀 99.3%）...')} className={`md:col-span-3 ${INP}`} />
              <ActionButton type="submit" variant="sky" size="sm" className="md:col-span-2">{tr(lang, 'Compile', '编译制度')}</ActionButton>
            </form>
            {institutions.length === 0 ? (
              <EmptyState compact description={tr(lang, 'No compiled institutions yet. Use the form above to codify recurring review judgments into executable L1/L2/L3 rules.', '暂未编译任何制度。在上方输入标题与理由即可将人工评审经验固化为可执行约束。')} />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                {institutions.map((it) => {
                  const pair = INST_TIERS[String(it.tier)];
                  return (
                    <div key={String(it.institution_id)} className={`${BOX} space-y-1`}>
                      <div className="flex items-center justify-between gap-2">
                        <Badge tone="sky" mono>{pair ? tr(lang, pair[0], pair[1]) : String(it.tier)}</Badge>
                        <span className="text-[10px] font-mono text-[var(--text-muted)]">{tr(lang, 'hits', '命中')} {Number(it.hit_count || 0)} | {tr(lang, 'fp', '误报')} {Number(it.false_positive_count || 0)}</span>
                      </div>
                      <div className="text-xs font-medium text-[var(--text-primary)]">{String(it.title)}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">{String(it.rationale)}</div>
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>
        </div>
      )}

      {subTab === 'fleet' && (
        <div className="space-y-4">
          {kpiRow('grid-cols-1 md:grid-cols-3', [
            [tr(lang, 'Tier A Physical NTFS Worktrees', 'Tier A 本地物理 Worktree 池'), `${num(fleet.tier_a_physical_count, fleet.tier_a_active)} / ${num(fleet.tier_a_worktree_cap, fleet.tier_a_cap, 8)}`, tr(lang, 'Windows NTFS hard cap <= 16 (default 8)', 'Windows NTFS 物理安全上限 <= 16（默认 8）')],
            [tr(lang, 'Tier B Logical / Remote Workers', 'Tier B 逻辑 / 队列 / 远程 API 池'), `${fm('total_workers')} / ${num(fleet.max_logical_fleet_size, fleet.tier_b_cap, 3000)}`, tr(lang, `${fm('active_workers')} active | ${fm('idle_workers')} idle | ${fm('paused_workers')} paused`, `活跃 ${fm('active_workers')} | 待命 ${fm('idle_workers')} | 暂停 ${fm('paused_workers')}`)],
            [tr(lang, 'Monthly Fleet Spend / Cap', '舰队月度消耗 / 上限'), `$${fm('total_spent_usd').toFixed(2)} / $${fm('total_budget_usd').toFixed(0)}`, tr(lang, 'Auto-pause on budget breach + 409 atomic checkout', '超预算自动暂停 + Paperclip 409 原子检出')],
          ])}
          <Panel
            title={tr(lang, 'O(clusters) Canvas2D Hierarchical Fleet Rollup (1 Chief over 10-20 Specialists)', 'O(clusters) Canvas2D 分层舰队全景（1 主管 + 10-20 专家跨度）')}
            right={
              <>
                <span className="text-[11px] font-mono text-[var(--text-muted)]">{tr(lang, `${fleetClusters.length} clusters`, `${fleetClusters.length} 个集群`)}</span>
                {demoHref && fleetClusters.length === 0 && (
                  <a href={demoHref} className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md sky-btn text-[11px] font-medium"><span>{demoLabel}</span><ArrowUpRight className="w-3 h-3" /></a>
                )}
              </>
            }
          >
            <FleetClusterCanvas clusters={fleetClusters} theme={theme} lang={lang} />
          </Panel>
          <Panel icon={<Radio className="w-4 h-4 text-[var(--sky-accent)]" />} title={tr(lang, 'Zero-Dep 4-Protocol Convergence (ACP v1 + MCP + AG-UI + A2A)', '四协议零依赖收敛总线（ACP v1 + MCP + AG-UI + A2A）')}>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              {standardsList.map((st, idx) => (
                <div key={String(st.name || idx)} className={BOX}>
                  <div className="flex items-center justify-between"><span className="text-xs font-semibold text-[var(--text-primary)]">{String(st.name || '')}</span><span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400">{formatStateLabel(lang, String(st.status || 'ready'))}</span></div>
                  <div className="text-[11px] font-mono text-[var(--text-muted)] mt-1">{String(st.version || st.protocol_version || '')}</div>
                  <div className="text-[11px] font-mono text-[var(--text-secondary)] mt-0.5 truncate">{String(st.endpoint || st.transport || '')}</div>
                </div>
              ))}
            </div>
          </Panel>
        </div>
      )}

      {subTab === 'arena' && (
        <div className="space-y-4">
          {asList(arenaQ.data?.runs).length === 0 ? (
            <Panel>
              <EmptyState title={tr(lang, 'No Blind-Room Arena Runs Yet', '暂无盲测竞技场评估记录')} description={tr(lang, 'Blind-Room Arena isolates competing model families so candidates cannot copy each other, ranks them against T0 deterministic tests first, and caps review rounds to stop diminishing returns.', '盲测竞技场隔离不同模型家族独立求解，优先采用 T0 确定性测试真值评分，并在收益递减时自动熔断评审轮次。')} action={<code className="text-[11px] font-mono px-2.5 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[var(--text-secondary)]">collab-hub arena create --title &quot;...&quot;</code>} demoHref={demoHref} demoLabel={demoLabel} />
            </Panel>
          ) : asList(arenaQ.data?.runs).map((runItem) => (
            <Panel key={String(runItem.arena_id)} title={String(runItem.title)} subtitle={String(runItem.spec_summary)} right={<div className="flex items-center gap-2 text-[11px] font-mono"><Badge mono>{String(runItem.context_policy) === 'blind_isolated' ? tr(lang, 'Blind Isolated', '盲测隔离') : String(runItem.context_policy)}</Badge><Badge mono>{tr(lang, 'Rounds', '轮次')} {Number(runItem.current_round || 0)}/{Number(runItem.max_review_rounds || 2)}</Badge></div>}>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                {asList(runItem.candidates).map((c) => (
                  <div key={String(c.candidate_id)} className={`rounded-xl p-3 bg-[var(--bg-subtle)] space-y-1 ${String(runItem.winner_candidate_id || '') === String(c.candidate_id || '') ? 'border-2 border-[var(--sky-accent)]' : 'border border-[var(--border-hairline)]'}`}>
                    <div className="flex items-center justify-between"><span className="text-xs font-semibold font-mono text-[var(--text-primary)]">{String(c.agent)} ({String(c.family || tr(lang, 'isolated', '隔离'))})</span><span className="text-xs font-mono font-semibold text-[var(--sky-accent)]">{tr(lang, 'Truth Score', '真值分')} {Number(c.truth_score || 0)}</span></div>
                    <p className="text-[11px] text-[var(--text-secondary)]">{String(c.summary || '')}</p>
                    <div className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400 flex items-center gap-1"><CheckCircle2 className="w-3 h-3" />{c.t0_passed ? tr(lang, 'T0 Deterministic Oracle Passed', 'T0 确定性测试已通过') : tr(lang, 'Pending T0 Oracle', '待 T0 测试验证')}</div>
                  </div>
                ))}
              </div>
              {asList(runItem.review_rounds).length > 0 && (
                <div className="flex flex-wrap gap-2 pt-2 border-t border-[var(--border-hairline)]">
                  {asList(runItem.review_rounds).map((r) => (
                    <Badge key={String(r.round)} mono>{tr(lang, `Round ${Number(r.round)} (${String(r.reviewer)}): crit/high=${Number(r.critical_high_found || 0)} | ${String(r.breaker_status)}`, `第 ${Number(r.round)} 轮 (${String(r.reviewer)}): 严重/高危=${Number(r.critical_high_found || 0)} | ${String(r.breaker_status)}`)}</Badge>
                  ))}
                </div>
              )}
            </Panel>
          ))}
        </div>
      )}

      {subTab === 'grokops' && (
        <div className="space-y-4">
          <Panel icon={<Flame className="w-4 h-4 text-amber-500" />} title={tr(lang, 'Prompt Cache Hit Flamegraph & Cost-per-Merged-Task FinOps', 'Prompt 缓存命中火焰图与有效合并成本 FinOps')} right={<span className="text-xs font-mono text-[var(--text-secondary)]">{tr(lang, `hit ${num(finops.overall_cache_hit_rate_pct, finops.cache_hit_rate_pct).toFixed(1)}% | $${Number(finops.cost_per_merged_task_usd || 0).toFixed(2)}/merged | waste $${Number(finops.abandoned_worktree_waste_usd || 0).toFixed(2)}`, `命中 ${num(finops.overall_cache_hit_rate_pct, finops.cache_hit_rate_pct).toFixed(1)}% | 每次合入 $${Number(finops.cost_per_merged_task_usd || 0).toFixed(2)} | 废弃分支损耗 $${Number(finops.abandoned_worktree_waste_usd || 0).toFixed(2)}`)}</span>}>
            {flameSegments.length === 0 ? (
              <EmptyState compact description={tr(lang, 'No prompt cache telemetry captured yet. Complete a task or inspect the interactive sample mission.', '暂未采集到 Prompt 缓存分段数据，执行任务后将自动汇总，或直接预览示例数据。')} demoHref={demoHref} demoLabel={demoLabel} />
            ) : (
              <div className="space-y-2">
                {flameSegments.map((seg) => {
                  const lbl = String(seg.label || seg.segment || 'segment');
                  const pct = num(seg.pct, seg.share_pct);
                  const cached = Boolean(seg.cached ?? seg.kind === 'cached');
                  return (
                    <div key={lbl} className="space-y-1">
                      <div className="flex items-center justify-between text-[11px]"><span className="text-[var(--text-primary)] font-medium">{lbl}</span><span className="font-mono text-[var(--text-muted)]">{Number(seg.tokens || 0).toLocaleString()} tok ({pct.toFixed(1)}%) | {cached ? tr(lang, 'CACHED', '已缓存') : tr(lang, 'UNCACHED', '未缓存')}</span></div>
                      <div className="h-2.5 w-full rounded bg-[var(--bg-subtle)] overflow-hidden"><div style={{ width: `${Math.max(4, Math.min(100, pct))}%` }} className={cached ? 'h-full bg-emerald-500' : (seg.risk === 'warn' || seg.severity === 'warn' ? 'h-full bg-amber-500' : 'h-full bg-sky-500')} /></div>
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Panel icon={<Sparkles className="w-4 h-4 text-[var(--sky-accent)]" />} title={tr(lang, 'File-Handoff War Rooms (Zero Group-Chat Token Burn)', '文件交接作战室（零群聊废话空烧）')}>
              {asList(warRoomQ.data?.war_rooms).length === 0 ? (
                <EmptyState compact description={tr(lang, 'No active file-handoff war rooms yet. War rooms coordinate agents via SHA-256 artifact slots instead of noisy chat threads.', '暂无活跃文件交接作战室。作战室通过 SHA-256 产物槽位交接，避免群聊上下文膨胀。')} demoHref={demoHref} demoLabel={previewLabel} />
              ) : asList(warRoomQ.data?.war_rooms).map((wr) => (
                <div key={String(wr.war_room_id)} className={`${BOX} space-y-2`}>
                  <div className="flex items-center justify-between"><span className="text-xs font-semibold text-[var(--text-primary)]">{String(wr.title)}</span><span className="text-[10px] font-mono text-[var(--text-muted)]">{String(wr.context_mode)}</span></div>
                  <div className="space-y-1">
                    {asList(wr.artifacts).map((a, i) => <div key={i} className="text-[11px] font-mono flex items-center justify-between text-[var(--text-secondary)]"><span>[{String(a.slot)}] {String(a.path)}</span><span className="text-[var(--text-muted)]">{String(a.author)} #{String(a.sha256)}</span></div>)}
                  </div>
                </div>
              ))}
            </Panel>

            <Panel icon={<Zap className="w-4 h-4 text-amber-500" />} title={tr(lang, 'Event-First Budgeted Routines', '事件驱动预算例程（防轮询空烧）')}>
              {asList(routineQ.data?.routines).length === 0 ? (
                <EmptyState compact description={tr(lang, 'No budgeted routines configured yet. Event-first routines coalesce bursts inside a dedup window and enforce strict USD caps.', '暂未配置事件驱动例程。预算例程可在防抖窗口内自动合并突发事件并限制美元上限。')} demoHref={demoHref} demoLabel={previewLabel} />
              ) : asList(routineQ.data?.routines).map((rt) => (
                <div key={String(rt.routine_id)} className={`${BOX} flex items-center justify-between gap-3`}>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[var(--text-primary)] truncate">{String(rt.title)}</div>
                    <div className="text-[11px] font-mono text-[var(--text-muted)]">{String(rt.trigger_mode)} | ${Number(rt.spent_usd || 0).toFixed(2)}/${Number(rt.budget_cap_usd || 0).toFixed(2)} | {tr(lang, 'skipped', '合并跳过')} {Number(rt.coalesced_skips || 0)}</div>
                  </div>
                  <ActionButton variant="sky" size="xs" className="shrink-0" onClick={() => v6Post('/api/v6/routines/trigger', { routine_id: String(rt.routine_id) }, (res) => (res.coalesced || res.status === 'coalesced') ? tr(lang, 'Routine coalesced inside dedup window (0 wasted tokens)', '触发已落入防抖窗口合并（0 浪费）') : tr(lang, 'Routine triggered within budget cap', '例程已在预算上限内触发'))}>{tr(lang, 'Trigger', '触发')}</ActionButton>
                </div>
              ))}
            </Panel>
          </div>

          <Panel title={tr(lang, 'Outcome Microapps & Declarative Data Spaces', '结果微应用与声明式数据空间')}>
            {asList(microappQ.data?.microapps).length === 0 ? (
              <EmptyState compact description={tr(lang, 'No outcome microapps published yet. Publish declarative JSON tables from verification runs without arbitrary HTML/JS execution.', '暂无已发布的结果微应用。可通过声明式 JSON 表格直接展示验证结果，无需执行不安全脚本。')} demoHref={demoHref} demoLabel={previewLabel} />
            ) : asList(microappQ.data?.microapps).map((app) => {
              const cols = Array.isArray((app.schema as { columns?: string[] } | undefined)?.columns) ? (app.schema as { columns: string[] }).columns : [];
              return (
                <div key={String(app.app_id)} className={`${BOX} space-y-2 overflow-x-auto`}>
                  <div className="flex items-center justify-between"><span className="text-xs font-semibold text-[var(--text-primary)]">{String(app.title)}</span><span className="text-[10px] font-mono text-[var(--text-muted)]">{tr(lang, 'SOP', '规程')}: {String(app.source_sop || tr(lang, 'compiled', '已编译'))}</span></div>
                  {cols.length > 0 && (
                    <table className="w-full text-left text-[11px] font-mono">
                      <thead><tr className="border-b border-[var(--border-hairline)] text-[var(--text-muted)]">{cols.map((c) => <th key={c} className="py-1.5 pr-4 font-medium">{c}</th>)}</tr></thead>
                      <tbody>{asList(app.data).map((row, idx) => <tr key={idx} className="border-b border-[var(--border-hairline)]/60 text-[var(--text-primary)]">{cols.map((c) => <td key={c} className="py-1.5 pr-4">{String(row[c] ?? '')}</td>)}</tr>)}</tbody>
                    </table>
                  )}
                </div>
              );
            })}
          </Panel>
        </div>
      )}

      {subTab === 'swarm' && <SwarmBoardPanel lang={lang} theme={theme} />}
    </div>
  );
}

export default GovernanceView;
