import { lazy, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertOctagon, CheckCircle2, FileDiff, GitMerge, Play, RefreshCw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal } from '../components/ConfirmModal';
import { DiffReviewPane } from '../components/DiffReviewPane';
import { LazyPane } from '../components/ErrorBoundary';
import { ActionButton, Badge, DataTable, EmptyState, Panel, statusTone, TabBar } from '../components/ui';
import { apiGet, apiPost } from '../lib/api';
import { useApiAction, usePollingResource } from '../lib/hooks';
import { formatStateLabel, type Lang, tr } from '../lib/i18n';
import type { WorktreePreflightResponse } from '../lib/types';
import type { GraphAssetEdge, GraphAssetNode } from '../viz/CodeStarGraph';

const CodeStarGraph = lazy(() => import('../viz/CodeStarGraph'));

export function CodeView({ lang, theme, overview, projectDir, onRefresh }: { lang: Lang; theme: 'dark' | 'light'; overview: Record<string, unknown>; projectDir: string; onRefresh: () => void }) {
  const { run } = useApiAction();
  const [selectedWt, setSelectedWt] = useState<string | null>(null);
  const [mergeTarget, setMergeTarget] = useState<string | null>(null);
  const [queueConfirm, setQueueConfirm] = useState(false);
  const [layoutType, setLayoutType] = useState<'dagre' | 'd3-force' | 'radial'>('dagre');
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);

  const qsProj = projectDir ? `?project_dir=${encodeURIComponent(projectDir)}` : '';
  const collisionsQ = usePollingResource<{
    worktrees: Array<{ task_id: string; member: string; branch_name: string; isolated_port?: number | null; verify_status?: string | null; touched_files: string[] }>;
    collisions: Array<{ severity: string; kind: string; worktree_a: { branch_name: string; member: string }; worktree_b: { branch_name: string; member: string }; direct_files: string[]; semantic_links: Array<{ file_a: string; file_b: string }> }>;
  }>(['v4-collisions', projectDir], `/api/v4/worktrees/collisions${qsProj}`);

  const graphQ = useQuery({
    queryKey: ['graph-assets', projectDir],
    queryFn: async () => {
      const [ov, rank] = await Promise.all([
        apiGet<{ assets?: GraphAssetNode[]; asset_edges?: GraphAssetEdge[]; edges?: GraphAssetEdge[] }>('/api/graph/overview'),
        apiGet<{ ranked?: Array<{ asset_id: string; rank_score: number }> }>('/api/graph/rank').catch(() => ({ ranked: [] })),
      ]);
      const scores = new Map((rank.ranked || []).map((r) => [r.asset_id, r.rank_score]));
      return { assets: (ov.assets || []).map((a) => ({ ...a, pagerank: a.pagerank ?? scores.get(a.asset_id) ?? 0.35 })), edges: ov.asset_edges || ov.edges || [] };
    },
  });

  const approvalsQ = usePollingResource<{ brakes: Array<{ brake_id: string; name: string; effect: string }> }>(['approvals'], '/api/approvals');
  const preflightQ = usePollingResource<WorktreePreflightResponse>(['v5-worktree-preflight', projectDir], `/api/v5/worktrees/preflight${qsProj}`, { staleTime: 25000, retry: false });

  const mergeQueue = (Array.isArray(overview.merge_queue) ? overview.merge_queue : []) as Array<{ task_id: string; branch_name: string; status: string; check_summary?: string }>;
  const wtList = collisionsQ.data?.worktrees || [];
  const collisions = collisionsQ.data?.collisions || [];
  const assets = graphQ.data?.assets || [];
  const edges = graphQ.data?.edges || [];
  const selectedAsset = assets.find((a) => a.asset_id === selectedAssetId) || null;
  const blastNeighbors = selectedAssetId
    ? edges.filter((e) => e.from_asset_id === selectedAssetId || e.to_asset_id === selectedAssetId).map((e) => assets.find((a) => a.asset_id === (e.from_asset_id === selectedAssetId ? e.to_asset_id : e.from_asset_id))).filter(Boolean)
    : [];
  const collisionPaths = collisions.flatMap((c) => [...(c.direct_files || []), ...(c.semantic_links || []).flatMap((s) => [s.file_a, s.file_b])]);

  const confirmMerge = () => {
    if (!mergeTarget) return;
    void run(() => apiPost<{ ok?: boolean; code?: string; error?: string }>('/api/worktrees/merge', { task_id: mergeTarget, confirmed: true, require_verified: true }), {
      key: 'merge',
      onSuccess: (res) => {
        if (res?.code === 'APPROVAL_REQUIRED') toast.info(res.error || tr(lang, 'Approval card created in Today view', '已触发安全审批，请回今日总览批准'));
        else toast.success(tr(lang, 'Branch verified & merged', '已验真合并到主干'));
        setMergeTarget(null);
        collisionsQ.refetch();
        onRefresh();
      },
    });
  };

  const confirmQueueProcess = () =>
    run(() => apiPost<{ merged?: unknown[]; failed?: Array<{ error?: string }> }>('/api/merge-queue/process', { confirmed: true, require_verified: true }), {
      key: 'mq-process',
      onSuccess: (res) => {
        const okCount = Array.isArray(res?.merged) ? res.merged.length : 0;
        const failList = Array.isArray(res?.failed) ? res.failed : [];
        if (failList.length > 0) toast.error(failList[0]?.error || tr(lang, `Merged ${okCount}, blocked ${failList.length}`, `成功合入 ${okCount} 项，拦截 ${failList.length} 项`));
        else toast.success(tr(lang, `Verified queue merged (${okCount})`, `安全合并队列执行完成 (${okCount} 项)`));
        setQueueConfirm(false);
        collisionsQ.refetch();
        onRefresh();
      },
    });

  const refreshCode = () => {
    collisionsQ.refetch();
    onRefresh();
  };
  const preflight = preflightQ.data;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{tr(lang, 'Branches & Code Map', '代码分支与依赖影响')}</h1>
        <p className="text-[13px] text-[var(--text-muted)] mt-1">{tr(lang, 'Keep agents on separate branches, check overlapping files before merging, and inspect module dependencies.', '隔离不同助手的修改分支，先预演验真再安全合并，并直观查看核心模块间的调用关系。')}</p>
      </div>

      {collisions.length > 0 && (
        <div className="p-4 rounded-2xl bg-[var(--status-err-bg)] border border-[var(--status-err)]/25 space-y-2 text-[13px]">
          <div className="flex items-center gap-2 font-semibold text-[var(--status-err)]"><AlertOctagon className="w-4 h-4" />{tr(lang, `${collisions.length} overlapping branch edit(s) detected`, `提醒：发现 ${collisions.length} 处多分支关联改动冲突`)}</div>
          {collisions.map((c, idx) => <div key={idx} className="font-mono text-xs text-[var(--text-primary)]">{c.worktree_a.branch_name} ({c.worktree_a.member}) {'<->'} {c.worktree_b.branch_name} ({c.worktree_b.member})</div>)}
        </div>
      )}

      <section className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <Panel padded={false} title={tr(lang, 'Active Isolated Branches', '活跃隔离工作分支')} className="lg:col-span-7">
          <DataTable
            headers={[{ label: tr(lang, 'Branch', '分支名'), className: 'px-5' }, { label: tr(lang, 'Agent', '助手') }, { label: tr(lang, 'Checks', '测试状态') }, { label: tr(lang, 'Actions', '操作'), className: 'px-5 text-right' }]}
            isEmpty={wtList.length === 0}
            empty={tr(lang, 'No active worktrees right now.', '暂无活跃隔离分支')}
          >
            {wtList.map((w) => (
              <tr key={w.task_id} className="hover:bg-[var(--bg-hover)]">
                <td className="py-3 px-5 font-mono text-xs">{w.branch_name}</td>
                <td className="py-3 px-3 text-xs">{w.member}{w.isolated_port ? ` (:${w.isolated_port})` : ''}</td>
                <td className="py-3 px-3"><Badge tone={statusTone(w.verify_status || 'pending')}>{formatStateLabel(lang, w.verify_status || 'pending')}</Badge></td>
                <td className="py-3 px-5 text-right space-x-1.5 whitespace-nowrap">
                  <ActionButton variant="ghost" size="sm" icon={<CheckCircle2 className="w-3 h-3" />} onClick={() => run(() => apiPost('/api/worktrees/verify', { task_id: w.task_id, preset: 'auto' }), { key: `ver:${w.task_id}`, success: tr(lang, 'Tests verified on branch', '分支测试已通过'), onSuccess: refreshCode })}>{tr(lang, 'Verify', '验真')}</ActionButton>
                  <ActionButton variant="ghost" size="sm" icon={<GitMerge className="w-3 h-3" />} onClick={() => run(() => apiPost('/api/merge-queue/enqueue', { task_id: w.task_id }), { key: `enq:${w.task_id}`, success: tr(lang, 'Added to merge queue', '已加入合并队列'), onSuccess: onRefresh })}>{tr(lang, 'Enqueue', '入队')}</ActionButton>
                  <ActionButton variant="ghost" size="sm" icon={<FileDiff className="w-3 h-3" />} onClick={() => setSelectedWt(w.task_id)}>{tr(lang, 'Diff', '代码审查')}</ActionButton>
                </td>
              </tr>
            ))}
          </DataTable>
        </Panel>

        <Panel
          className="lg:col-span-5"
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>{tr(lang, 'Merge Queue', '安全合并队列')}</span>
              {preflight && (
                <Badge tone={preflight.status === 'conflict' ? 'err' : 'ok'} mono className="uppercase">
                  {preflight.status === 'conflict' ? tr(lang, `Pre-Flight: ${preflight.total_conflicts} Conflicts`, `预检冲突 ${preflight.total_conflicts} 处`) : tr(lang, 'Pre-Flight: Clean', '预检无冲突')}
                </Badge>
              )}
            </span>
          }
          right={
            <>
              <ActionButton variant="ghost" size="sm" onClick={() => run(() => Promise.all([apiPost('/api/merge-queue/validate', {}), preflightQ.refetch()]), { key: 'mq-val', success: tr(lang, 'Preflight check passed', '预演检查完成') })}>{tr(lang, 'Dry Run', '预演冲突')}</ActionButton>
              <ActionButton variant="accent" size="sm" disabled={mergeQueue.length === 0} icon={<Play className="w-3 h-3" />} onClick={() => setQueueConfirm(true)}>{tr(lang, 'Merge Queue', '顺序验真合入')}</ActionButton>
            </>
          }
        >
          {mergeQueue.length === 0 ? (
            <EmptyState compact description={tr(lang, 'Queue is empty.', '当前合并队列空闲')} />
          ) : (
            <div className="space-y-2.5 text-xs">
              {mergeQueue.map((mq) => (
                <div key={mq.task_id} className="p-3.5 rounded-xl subtle-band flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-mono text-xs font-medium truncate">{mq.branch_name}</div>
                    <div className="text-[var(--text-muted)] mt-0.5 truncate">{mq.status}{mq.check_summary ? ` | ${mq.check_summary}` : ''}</div>
                  </div>
                  <ActionButton variant="accent" size="sm" onClick={() => setMergeTarget(mq.task_id)} className="shrink-0">{tr(lang, 'Merge Verified', '验真合入')}</ActionButton>
                </div>
              ))}
            </div>
          )}
        </Panel>
      </section>

      <section className="paper-card rounded-2xl overflow-hidden h-[560px]">
        <DiffReviewPane taskId={selectedWt || wtList[0]?.task_id || null} lang={lang} theme={theme} worktrees={wtList} onSelectWorktree={setSelectedWt} onRefresh={refreshCode} />
      </section>

      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">{tr(lang, 'Module Dependency Map', '项目代码依赖关系图')}</h2>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">{tr(lang, 'Click a module card to see which files depend on it before editing.', '点击任一模块卡片，右侧即刻列出受影响的下游模块。')}</p>
          </div>
          <div className="flex items-center gap-2">
            <TabBar items={[{ id: 'dagre' as const, label: tr(lang, 'Flow', '层级') }, { id: 'd3-force' as const, label: tr(lang, 'Force', '力导') }, { id: 'radial' as const, label: tr(lang, 'Radial', '放射') }]} value={layoutType} onChange={setLayoutType} ariaLabel={tr(lang, 'Graph layout', '图谱布局')} variant="segment" />
            <ActionButton variant="ghost" size="md" icon={<RefreshCw className="w-3.5 h-3.5" />} onClick={() => run(() => apiPost('/api/graph/scan-assets', { project_dir: projectDir || undefined, max_files: 180 }), { key: 'scan', success: tr(lang, 'Code map updated', '代码依赖图已刷新'), onSuccess: () => graphQ.refetch() })}>{tr(lang, 'Rescan', '重扫图谱')}</ActionButton>
          </div>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          <div className="xl:col-span-8">
            <LazyPane lang={lang} label={tr(lang, 'Dependency Map', '代码依赖图')} height="420px">
              <CodeStarGraph assets={assets} edges={edges} collisionPaths={collisionPaths} layoutType={layoutType} theme={theme} lang={lang} onSelectAsset={setSelectedAssetId} />
            </LazyPane>
          </div>
          <div className="xl:col-span-4 space-y-4 text-xs">
            <Panel title={tr(lang, 'Blast Radius Inspector', '改前影响面检查')}>
              {selectedAsset ? (
                <div className="space-y-2.5">
                  <div className="p-3 rounded-xl subtle-band">
                    <div className="font-mono text-xs font-medium text-[var(--accent-primary)]">{selectedAsset.ref_path || selectedAsset.name}</div>
                    <div className="text-[var(--text-muted)] mt-1">{tr(lang, `Importance ${Number(selectedAsset.pagerank || 0).toFixed(2)} | ${blastNeighbors.length} linked modules`, `核心度 ${Number(selectedAsset.pagerank || 0).toFixed(2)} | 关联模块 ${blastNeighbors.length} 个`)}</div>
                  </div>
                  <div className="space-y-1.5 max-h-40 overflow-y-auto">
                    {blastNeighbors.map((nb) => nb && <div key={nb.asset_id} className="px-3 py-2 rounded-lg subtle-band font-mono text-[11px]">{nb.ref_path || nb.name}</div>)}
                  </div>
                </div>
              ) : (
                <p className="text-[var(--text-muted)] leading-relaxed">{tr(lang, 'Select any file node on the left to inspect its dependents.', '点击左侧模块卡片即可看到它会波及哪些文件。')}</p>
              )}
            </Panel>
            <Panel icon={<ShieldCheck className="w-4 h-4 text-[var(--status-ok)]" />} title={tr(lang, 'Active Safety Brakes', '生效中的安全闸门')}>
              {(approvalsQ.data?.brakes || []).length === 0 ? (
                <p className="text-[var(--text-muted)] py-2">{tr(lang, 'No safety brakes configured yet. Run Workspace Scan from the Launchpad to activate default brakes.', '暂未开启安全闸门，可在工作台快速引导中一键扫描并启用默认闸门。')}</p>
              ) : (
                <div className="space-y-1.5">
                  {(approvalsQ.data?.brakes || []).slice(0, 4).map((b) => (
                    <div key={b.brake_id} className="px-3 py-2 rounded-lg subtle-band flex items-center justify-between gap-2"><span className="truncate font-medium">{b.name || b.brake_id}</span><span className="text-[var(--text-muted)] shrink-0">{b.effect}</span></div>
                  ))}
                </div>
              )}
            </Panel>
          </div>
        </div>
      </section>

      <ConfirmModal open={Boolean(mergeTarget)} title={tr(lang, 'Confirm Verified Merge?', '确认严格验真合并到主干？')} description={tr(lang, 'Verifies reviewed commit SHA and passing tests (require_verified=true) before merging.', '合并前会强校验已审阅提交与测试全绿结果（require_verified=true），未通过会自动拦下。')} confirmLabel={tr(lang, 'Merge Branch', '确认合入')} cancelLabel={tr(lang, 'Cancel', '取消')} danger={false} onConfirm={confirmMerge} onCancel={() => setMergeTarget(null)} />
      <ConfirmModal open={queueConfirm} title={tr(lang, 'Process Verified Merge Queue?', '执行安全合并队列？')} description={tr(lang, 'Processes ready branches sequentially with require_verified=true and stops on any failure.', '按顺序核验各分支测试结果后依次合并到主干，遇到问题会立刻暂停。')} confirmLabel={tr(lang, 'Process Now', '开始合入')} cancelLabel={tr(lang, 'Cancel', '取消')} danger={false} onConfirm={confirmQueueProcess} onCancel={() => setQueueConfirm(false)} />
    </div>
  );
}
