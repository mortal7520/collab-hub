import { lazy, Suspense, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertOctagon, CheckCircle2, FileDiff, GitMerge, Play, RefreshCw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal } from '../components/ConfirmModal';
import { DiffReviewPane } from '../components/DiffReviewPane';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiGet, apiPost } from '../lib/api';
import { formatStateLabel, Lang, tr } from '../lib/i18n';
import type { WorktreePreflightResponse } from '../lib/types';
import type { GraphAssetEdge, GraphAssetNode } from '../viz/CodeStarGraph';

const CodeStarGraph = lazy(() => import('../viz/CodeStarGraph'));

interface CodeViewProps {
  lang: Lang;
  theme: 'dark' | 'light';
  overview: Record<string, unknown>;
  projectDir: string;
  onRefresh: () => void;
}

export function CodeView({ lang, theme, overview, projectDir, onRefresh }: CodeViewProps) {
  const [selectedWt, setSelectedWt] = useState<string | null>(null);
  const [mergeTarget, setMergeTarget] = useState<string | null>(null);
  const [queueConfirm, setQueueConfirm] = useState(false);
  const [layoutType, setLayoutType] = useState<'dagre' | 'd3-force' | 'radial'>('dagre');
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);

  const collisionsQuery = useQuery({
    queryKey: ['v4-collisions', projectDir],
    queryFn: () => apiGet<{
      worktrees: Array<{ task_id: string; member: string; branch_name: string; isolated_port?: number | null; verify_status?: string | null; touched_files: string[] }>;
      collisions: Array<{ severity: string; kind: string; worktree_a: { branch_name: string; member: string }; worktree_b: { branch_name: string; member: string }; direct_files: string[]; semantic_links: Array<{ file_a: string; file_b: string }> }>;
    }>(projectDir ? `/api/v4/worktrees/collisions?project_dir=${encodeURIComponent(projectDir)}` : '/api/v4/worktrees/collisions'),
  });

  const graphQuery = useQuery({
    queryKey: ['graph-assets', projectDir],
    queryFn: async () => {
      const [ov, rank] = await Promise.all([
        apiGet<{ assets?: GraphAssetNode[]; asset_edges?: GraphAssetEdge[]; edges?: GraphAssetEdge[] }>('/api/graph/overview'),
        apiGet<{ ranked?: Array<{ asset_id: string; rank_score: number }> }>('/api/graph/rank').catch(() => ({ ranked: [] })),
      ]);
      const scoreMap = new Map((rank.ranked || []).map((r) => [r.asset_id, r.rank_score]));
      const assets = (ov.assets || []).map((a) => ({
        ...a,
        pagerank: a.pagerank ?? scoreMap.get(a.asset_id) ?? 0.35,
      }));
      const edges = ov.asset_edges || ov.edges || [];
      return { assets, edges };
    },
  });

  const approvalsQuery = useQuery({
    queryKey: ['approvals'],
    queryFn: () => apiGet<{
      brakes: Array<{ brake_id: string; name: string; kind: string; target_pattern: string; effect: string; enabled: boolean }>;
    }>('/api/approvals'),
  });

  const preflightQuery = useQuery({
    queryKey: ['v5-worktree-preflight', projectDir],
    queryFn: () =>
      apiGet<WorktreePreflightResponse>(
        projectDir
          ? `/api/v5/worktrees/preflight?project_dir=${encodeURIComponent(projectDir)}`
          : '/api/v5/worktrees/preflight',
      ),
    staleTime: 25000,
    retry: false,
  });

  const preflight = preflightQuery.data;

  const mergeQueue = (Array.isArray(overview.merge_queue) ? overview.merge_queue : []) as Array<{ task_id: string; branch_name: string; status: string; check_summary?: string }>;
  const wtList = collisionsQuery.data?.worktrees || [];
  const collisions = collisionsQuery.data?.collisions || [];

  const assets = graphQuery.data?.assets || [];
  const edges = graphQuery.data?.edges || [];
  const selectedAsset = assets.find((a) => a.asset_id === selectedAssetId) || null;
  const blastNeighbors = selectedAssetId
    ? edges
        .filter((e) => e.from_asset_id === selectedAssetId || e.to_asset_id === selectedAssetId)
        .map((e) => assets.find((a) => a.asset_id === (e.from_asset_id === selectedAssetId ? e.to_asset_id : e.from_asset_id)))
        .filter(Boolean)
    : [];

  const collisionPaths: string[] = [];
  for (const col of collisions) {
    collisionPaths.push(...(col.direct_files || []));
    for (const s of col.semantic_links || []) collisionPaths.push(s.file_a, s.file_b);
  }

  const verifyWorktree = async (taskId: string) => {
    try {
      await apiPost('/api/worktrees/verify', { task_id: taskId, preset: 'auto' });
      toast.success(tr(lang, 'Tests verified on branch', '分支测试已通过'));
      collisionsQuery.refetch();
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const enqueueWorktree = async (taskId: string) => {
    try {
      await apiPost('/api/merge-queue/enqueue', { task_id: taskId });
      toast.success(tr(lang, 'Added to merge queue', '已加入合并队列'));
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const confirmMerge = async () => {
    if (!mergeTarget) return;
    try {
      const res = await apiPost<{ ok?: boolean; code?: string; error?: string }>('/api/worktrees/merge', {
        task_id: mergeTarget,
        confirmed: true,
        require_verified: true,
      });
      if (res?.code === 'APPROVAL_REQUIRED') {
        toast.info(res.error || tr(lang, 'Approval card created in Today view', '已触发安全审批，请回今日总览批准'));
      } else {
        toast.success(tr(lang, 'Branch verified & merged', '已验真合并到主干'));
      }
      setMergeTarget(null);
      collisionsQuery.refetch();
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const confirmQueueProcess = async () => {
    try {
      const res = await apiPost<{ merged?: unknown[]; failed?: Array<{ error?: string }> }>('/api/merge-queue/process', {
        confirmed: true,
        require_verified: true,
      });
      const okCount = Array.isArray(res?.merged) ? res.merged.length : 0;
      const failList = Array.isArray(res?.failed) ? res.failed : [];
      if (failList.length > 0) {
        toast.error(failList[0]?.error || tr(lang, `Merged ${okCount}, blocked ${failList.length}`, `成功合入 ${okCount} 项，拦截 ${failList.length} 项`));
      } else {
        toast.success(tr(lang, `Verified queue merged (${okCount})`, `安全合并队列执行完成 (${okCount} 项)`));
      }
      setQueueConfirm(false);
      collisionsQuery.refetch();
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const triggerScan = async () => {
    try {
      await apiPost('/api/graph/scan-assets', { project_dir: projectDir || undefined, max_files: 180 });
      toast.success(tr(lang, 'Code map updated', '代码依赖图已刷新'));
      graphQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{tr(lang, 'Branches & Code Map', '代码分支与依赖影响')}</h1>
        <p className="text-[13px] text-[var(--text-muted)] mt-1">
          {tr(lang, 'Keep agents on separate branches, check overlapping files before merging, and inspect module dependencies.', '隔离不同助手的修改分支，先预演验真再安全合并，并直观查看核心模块间的调用关系。')}
        </p>
      </div>

      {collisions.length > 0 && (
        <div className="p-4 rounded-2xl bg-[var(--status-err-bg)] border border-[var(--status-err)]/25 space-y-2 text-[13px]">
          <div className="flex items-center gap-2 font-semibold text-[var(--status-err)]">
            <AlertOctagon className="w-4 h-4" />
            {tr(lang, `${collisions.length} overlapping branch edit(s) detected`, `提醒：发现 ${collisions.length} 处多分支关联改动冲突`)}
          </div>
          {collisions.map((c, idx) => (
            <div key={idx} className="font-mono text-xs text-[var(--text-primary)]">
              {c.worktree_a.branch_name} ({c.worktree_a.member}) {'<->'} {c.worktree_b.branch_name} ({c.worktree_b.member})
            </div>
          ))}
        </div>
      )}

      {/* Active Branches & Merge Queue */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-7 paper-card rounded-2xl overflow-hidden">
          <div className="px-5 py-4 hairline-b flex items-center justify-between">
            <h2 className="text-sm font-semibold">{tr(lang, 'Active Isolated Branches', '活跃隔离工作分支')}</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead>
                <tr className="hairline-b subtle-band text-xs text-[var(--text-muted)]">
                  <th className="py-2.5 px-5 font-medium">{tr(lang, 'Branch', '分支名')}</th>
                  <th className="py-2.5 px-3 font-medium">{tr(lang, 'Agent', '助手')}</th>
                  <th className="py-2.5 px-3 font-medium">{tr(lang, 'Checks', '测试状态')}</th>
                  <th className="py-2.5 px-5 font-medium text-right">{tr(lang, 'Actions', '操作')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {wtList.length === 0 ? (
                  <tr><td colSpan={4} className="py-8 text-center text-xs text-[var(--text-muted)]">{tr(lang, 'No active worktrees right now.', '暂无活跃隔离分支')}</td></tr>
                ) : wtList.map((w) => (
                  <tr key={w.task_id} className="hover:bg-[var(--bg-hover)]">
                    <td className="py-3 px-5 font-mono text-xs">{w.branch_name}</td>
                    <td className="py-3 px-3 text-xs">{w.member}{w.isolated_port ? ` (:${w.isolated_port})` : ''}</td>
                    <td className="py-3 px-3 text-xs">
                      <span className={`px-2 py-0.5 rounded-md ${
                        w.verify_status === 'passed' || w.verify_status === 'pass'
                          ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'
                          : 'subtle-band text-[var(--text-secondary)]'
                      }`}>
                        {formatStateLabel(lang, w.verify_status || 'pending')}
                      </span>
                    </td>
                    <td className="py-3 px-5 text-right space-x-1.5 whitespace-nowrap">
                      <button type="button" onClick={() => verifyWorktree(w.task_id)} className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-lg ghost-btn text-xs">
                        <CheckCircle2 className="w-3 h-3" />{tr(lang, 'Verify', '验真')}
                      </button>
                      <button type="button" onClick={() => enqueueWorktree(w.task_id)} className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-lg ghost-btn text-xs">
                        <GitMerge className="w-3 h-3" />{tr(lang, 'Enqueue', '入队')}
                      </button>
                      <button type="button" onClick={() => setSelectedWt(w.task_id)} className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-lg ghost-btn text-xs">
                        <FileDiff className="w-3 h-3" />{tr(lang, 'Diff', '代码审查')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="lg:col-span-5 paper-card rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">{tr(lang, 'Merge Queue', '安全合并队列')}</h2>
              {preflight && (
                <span
                  className={`font-mono text-[10px] px-1.5 py-0.5 rounded uppercase ${
                    preflight.status === 'conflict'
                      ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]'
                      : 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'
                  }`}
                >
                  {preflight.status === 'conflict'
                    ? tr(lang, `Pre-Flight: ${preflight.total_conflicts} Conflicts`, `预检冲突 ${preflight.total_conflicts} 处`)
                    : tr(lang, 'Pre-Flight: Clean', '预检无冲突')}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  Promise.all([
                    apiPost('/api/merge-queue/validate', {}),
                    preflightQuery.refetch(),
                  ])
                    .then(() => toast.success(tr(lang, 'Preflight check passed', '预演检查完成')))
                    .catch((e) => toast.error(e.message))
                }
                className="btn-press px-2.5 py-1.5 rounded-lg ghost-btn text-xs"
              >
                {tr(lang, 'Dry Run', '预演冲突')}
              </button>
              <button
                type="button"
                disabled={mergeQueue.length === 0}
                onClick={() => setQueueConfirm(true)}
                className="btn-press inline-flex items-center gap-1 px-3 py-1.5 rounded-lg accent-btn text-xs font-medium disabled:opacity-45"
              >
                <Play className="w-3 h-3" />{tr(lang, 'Merge Queue', '顺序验真合入')}
              </button>
            </div>
          </div>

          {mergeQueue.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--text-muted)] subtle-band rounded-xl">
              {tr(lang, 'Queue is empty.', '当前合并队列空闲')}
            </div>
          ) : (
            <div className="space-y-2.5 text-xs">
              {mergeQueue.map((mq) => (
                <div key={mq.task_id} className="p-3.5 rounded-xl subtle-band flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-mono text-xs font-medium truncate">{mq.branch_name}</div>
                    <div className="text-[var(--text-muted)] mt-0.5 truncate">{mq.status} {mq.check_summary ? `| ${mq.check_summary}` : ''}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setMergeTarget(mq.task_id)}
                    className="btn-press px-3 py-1.5 rounded-lg accent-btn font-medium shrink-0"
                  >
                    {tr(lang, 'Merge Verified', '验真合入')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Embedded Line-Level Diff Review Surface */}
      <section className="paper-card rounded-2xl overflow-hidden h-[560px]">
        <DiffReviewPane
          taskId={selectedWt || wtList[0]?.task_id || null}
          lang={lang}
          theme={theme}
          worktrees={wtList}
          onSelectWorktree={(wtId) => setSelectedWt(wtId)}
          onRefresh={() => {
            collisionsQuery.refetch();
            onRefresh();
          }}
        />
      </section>

      {/* Module Dependency Cards + Blast Radius */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">{tr(lang, 'Module Dependency Map', '项目代码依赖关系图')}</h2>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">
              {tr(lang, 'Click a module card to see which files depend on it before editing.', '点击任一模块卡片，右侧即刻列出受影响的下游模块。')}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="inline-flex items-center p-1 rounded-xl subtle-band text-xs">
              {([
                { id: 'dagre', label: tr(lang, 'Flow', '层级') },
                { id: 'd3-force', label: tr(lang, 'Force', '力导') },
                { id: 'radial', label: tr(lang, 'Radial', '放射') },
              ] as const).map((lt) => (
                <button
                  key={lt.id}
                  type="button"
                  onClick={() => setLayoutType(lt.id)}
                  className={`btn-press px-2.5 py-1 rounded-lg ${layoutType === lt.id ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-medium shadow-xs' : 'text-[var(--text-secondary)]'}`}
                >
                  {lt.label}
                </button>
              ))}
            </div>
            <button type="button" onClick={triggerScan} className="btn-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl ghost-btn text-xs">
              <RefreshCw className="w-3.5 h-3.5" />{tr(lang, 'Rescan', '重扫图谱')}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          <div className="xl:col-span-8">
            <ErrorBoundary lang={lang} fallbackLabel={tr(lang, 'Dependency Map', '代码依赖图')}>
              <Suspense fallback={<PanelSkeleton height="420px" lang={lang} />}>
                <CodeStarGraph
                  assets={assets}
                  edges={edges}
                  collisionPaths={collisionPaths}
                  layoutType={layoutType}
                  theme={theme}
                  lang={lang}
                  onSelectAsset={(id) => setSelectedAssetId(id)}
                />
              </Suspense>
            </ErrorBoundary>
          </div>

          <div className="xl:col-span-4 space-y-4">
            <div className="paper-card rounded-2xl p-5 space-y-3 text-xs">
              <h3 className="text-sm font-semibold">{tr(lang, 'Blast Radius Inspector', '改前影响面检查')}</h3>
              {selectedAsset ? (
                <div className="space-y-2.5">
                  <div className="p-3 rounded-xl subtle-band">
                    <div className="font-mono text-xs font-medium text-[var(--accent-primary)]">{selectedAsset.ref_path || selectedAsset.name}</div>
                    <div className="text-[var(--text-muted)] mt-1">
                      {tr(lang, `Importance ${Number(selectedAsset.pagerank || 0).toFixed(2)} | ${blastNeighbors.length} linked modules`, `核心度 ${Number(selectedAsset.pagerank || 0).toFixed(2)} | 关联模块 ${blastNeighbors.length} 个`)}
                    </div>
                  </div>
                  <div className="space-y-1.5 max-h-40 overflow-y-auto">
                    {blastNeighbors.map((nb) => nb && (
                      <div key={nb.asset_id} className="px-3 py-2 rounded-lg subtle-band font-mono text-[11px]">
                        {nb.ref_path || nb.name}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="text-[var(--text-muted)] leading-relaxed">
                  {tr(lang, 'Select any file node on the left to inspect its dependents.', '点击左侧模块卡片即可看到它会波及哪些文件。')}
                </p>
              )}
            </div>

            <div className="paper-card rounded-2xl p-5 space-y-2.5 text-xs">
              <div className="flex items-center gap-2 font-semibold text-sm">
                <ShieldCheck className="w-4 h-4 text-[var(--status-ok)]" />
                {tr(lang, 'Active Safety Brakes', '生效中的安全闸门')}
              </div>
              <div className="space-y-1.5">
                {(approvalsQuery.data?.brakes || []).length === 0 ? (
                  <p className="text-[var(--text-muted)] py-2">
                    {tr(lang, 'No safety brakes configured yet. Run Workspace Scan from the Launchpad to activate default brakes.', '暂未开启安全闸门，可在工作台快速引导中一键扫描并启用默认闸门。')}
                  </p>
                ) : (approvalsQuery.data?.brakes || []).slice(0, 4).map((b) => (
                  <div key={b.brake_id} className="px-3 py-2 rounded-lg subtle-band flex items-center justify-between gap-2">
                    <span className="truncate font-medium">{b.name || b.brake_id}</span>
                    <span className="text-[var(--text-muted)] shrink-0">{b.effect}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      <ConfirmModal
        open={Boolean(mergeTarget)}
        title={tr(lang, 'Confirm Verified Merge?', '确认严格验真合并到主干？')}
        description={tr(lang, 'Verifies reviewed commit SHA and passing tests (require_verified=true) before merging.', '合并前会强校验已审阅提交与测试全绿结果（require_verified=true），未通过会自动拦下。')}
        confirmLabel={tr(lang, 'Merge Branch', '确认合入')}
        cancelLabel={tr(lang, 'Cancel', '取消')}
        danger={false}
        onConfirm={confirmMerge}
        onCancel={() => setMergeTarget(null)}
      />

      <ConfirmModal
        open={queueConfirm}
        title={tr(lang, 'Process Verified Merge Queue?', '执行安全合并队列？')}
        description={tr(lang, 'Processes ready branches sequentially with require_verified=true and stops on any failure.', '按顺序核验各分支测试结果后依次合并到主干，遇到问题会立刻暂停。')}
        confirmLabel={tr(lang, 'Process Now', '开始合入')}
        cancelLabel={tr(lang, 'Cancel', '取消')}
        danger={false}
        onConfirm={confirmQueueProcess}
        onCancel={() => setQueueConfirm(false)}
      />
    </div>
  );
}
