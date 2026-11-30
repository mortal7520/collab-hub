import { lazy, Suspense, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiGet, apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';
import type { GraphAssetEdge, GraphAssetNode } from '../viz/CodeStarGraph';

const CodeStarGraph = lazy(() => import('../viz/CodeStarGraph'));

interface GraphViewProps {
  lang: Lang;
  theme: 'dark' | 'light';
  projectDir: string;
}

export function GraphView({ lang, theme, projectDir }: GraphViewProps) {
  const [layoutType, setLayoutType] = useState<'d3-force' | 'dagre' | 'radial'>('d3-force');
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);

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
  const collisionsQuery = useQuery({
    queryKey: ['v4-collisions', projectDir],
    queryFn: () => apiGet<{ worktrees: Array<{ touched_files: string[] }>; collisions: Array<{ direct_files: string[]; semantic_links: Array<{ file_a: string; file_b: string }> }> }>('/api/v4/worktrees/collisions'),
  });
  const approvalsQuery = useQuery({
    queryKey: ['approvals'],
    queryFn: () => apiGet<{
      approvals: Array<{ approval_id: string; status: string; risk_level: string; action_type: string; member: string; summary: string }>;
      brakes: Array<{ brake_id: string; name: string; kind: string; target_pattern: string; effect: string; enabled: boolean }>;
    }>('/api/approvals'),
  });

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
  for (const col of collisionsQuery.data?.collisions || []) {
    collisionPaths.push(...(col.direct_files || []));
    for (const s of col.semantic_links || []) {
      collisionPaths.push(s.file_a, s.file_b);
    }
  }

  const triggerScan = async () => {
    try {
      await apiPost('/api/graph/scan-assets', { project_dir: projectDir || undefined, max_files: 180 });
      toast.success(tr(lang, 'Code star graph rescanned', '代码星图已重扫'));
      graphQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  return (
    <div className="space-y-4">
      <div className="surface-panel rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xs font-semibold">{tr(lang, 'Code Star Graph (AntV G6) & Execution Brakes', '代码依赖星图与执行刹车闸门')}</h2>
          <p className="text-[11px] text-[var(--text-muted)]">
            {tr(lang, 'Node size = PageRank centrality; red halo = active cross-worktree semantic collision.', '节点越大核心度越高；红环代表当前多分支工作树正在修改的碰撞热点。')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-xs">
            {(['d3-force', 'dagre', 'radial'] as const).map((lt) => (
              <button
                key={lt}
                type="button"
                onClick={() => setLayoutType(lt)}
                className={`btn-press px-2 py-1 rounded text-[11px] ${layoutType === lt ? 'bg-[var(--bg-active)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`}
              >
                {lt}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={triggerScan}
            className="btn-press flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-[var(--border-strong)] text-xs hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className="w-3.5 h-3.5" />{tr(lang, 'Scan Assets', '重扫图谱')}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-8">
          <ErrorBoundary fallbackLabel="AntV G6 Star Graph">
            <Suspense fallback={<PanelSkeleton height="460px" />}>
              <CodeStarGraph
                assets={assets}
                edges={edges}
                collisionPaths={collisionPaths}
                layoutType={layoutType}
                theme={theme}
                onSelectAsset={(id) => setSelectedAssetId(id)}
              />
            </Suspense>
          </ErrorBoundary>
        </div>

        <div className="xl:col-span-4 space-y-4">
          <div className="surface-panel rounded-xl p-4 space-y-2.5">
            <h3 className="text-xs font-semibold">{tr(lang, 'Blast Radius Inspector', '影响面扩散分析')}</h3>
            {selectedAsset ? (
              <div className="space-y-2 text-xs">
                <div className="p-2.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
                  <div className="font-mono text-[11px] text-[var(--status-ok)]">{selectedAsset.ref_path || selectedAsset.name}</div>
                  <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                    PageRank: {Number(selectedAsset.pagerank || 0).toFixed(2)} | {blastNeighbors.length} direct neighbors
                  </div>
                </div>
                <div className="space-y-1 max-h-40 overflow-y-auto">
                  {blastNeighbors.map((nb) => nb && (
                    <div key={nb.asset_id} className="px-2 py-1 rounded bg-[var(--bg-canvas)] font-mono text-[11px]">
                      {nb.ref_path || nb.name}
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-xs text-[var(--text-muted)]">{tr(lang, 'Click any node in the star graph to inspect its Blast Radius.', '点击左侧星图任意节点，查看直接波及的依赖文件。')}</p>
            )}
          </div>

          <div className="surface-panel rounded-xl p-4 space-y-2.5">
            <h3 className="text-xs font-semibold flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-ok)]" />
              {tr(lang, 'Execution Brakes', '运行时审批与安全刹车')}
            </h3>
            <div className="space-y-1.5 text-xs">
              {(approvalsQuery.data?.brakes || []).slice(0, 6).map((b) => (
                <div key={b.brake_id} className="p-2 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] flex items-center justify-between">
                  <div className="min-w-0">
                    <div className="font-medium truncate">{b.name}</div>
                    <div className="font-mono text-[10px] text-[var(--text-muted)]">{b.kind} ({b.effect})</div>
                  </div>
                  <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${b.enabled ? 'bg-emerald-500/15 text-[var(--status-ok)]' : 'bg-[var(--bg-elevated)]'}`}>
                    {b.enabled ? 'ON' : 'OFF'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
