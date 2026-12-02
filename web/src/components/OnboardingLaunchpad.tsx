import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowUpRight,
  CheckCircle2,
  Compass,
  FolderSearch,
  PlugZap,
  Plus,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiGet, apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';

interface DetectedClient {
  id: string;
  name: string;
  exists: boolean;
  server_count?: number;
  will_sync?: boolean;
}

interface SetupPlanResponse {
  ok?: boolean;
  profile?: string;
  detected_clients?: DetectedClient[];
  target_clients?: string[];
  ephemeral_npx_warning?: string;
}

interface BootstrapResponse {
  projects_scanned?: number;
  total_assets_scanned?: number;
  total_edges_scanned?: number;
  brakes_added?: number;
  triggers_added?: number;
  memories_seeded?: number;
}

interface OnboardingLaunchpadProps {
  lang: Lang;
  onRefresh: () => void;
  onOpenDispatch: () => void;
  onOpenTopology?: () => void;
}

export function OnboardingLaunchpad({
  lang,
  onRefresh,
  onOpenDispatch,
  onOpenTopology,
}: OnboardingLaunchpadProps) {
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectedCount, setConnectedCount] = useState<number | null>(null);
  const [scanBusy, setScanBusy] = useState(false);
  const [scanResult, setScanResult] = useState<BootstrapResponse | null>(null);

  const planQuery = useQuery({
    queryKey: ['setup-plan'],
    queryFn: () => apiGet<SetupPlanResponse>('/api/setup/plan'),
    staleTime: 30000,
    retry: false,
  });

  const allClients = planQuery.data?.detected_clients || [];
  const detectedClients = allClients.filter((c) => c.exists);

  const handleConnectTools = async () => {
    setConnectBusy(true);
    try {
      const res = await apiPost<{
        client_sync?: Array<{ client_id: string; ok: boolean }>;
        synced_clients?: string[];
      }>('/api/setup/apply', { confirmed: true });
      const synced = Array.isArray(res?.client_sync)
        ? res.client_sync.filter((r) => r.ok).length
        : (Array.isArray(res?.synced_clients) ? res.synced_clients.length : detectedClients.length);
      setConnectedCount(synced);
      toast.success(
        tr(
          lang,
          `Connected CollabHub to ${synced} detected AI tool(s)`,
          `已将 CollabHub 接入 ${synced} 个已检测的 AI 工具`,
        ),
      );
      planQuery.refetch();
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setConnectBusy(false);
    }
  };

  const handleBootstrap = async () => {
    setScanBusy(true);
    try {
      const res = await apiPost<BootstrapResponse>('/api/system/bootstrap', {});
      setScanResult(res);
      toast.success(
        tr(
          lang,
          `Indexed ${res.total_assets_scanned || 0} files and enabled safety brakes`,
          `已索引 ${res.total_assets_scanned || 0} 个文件并启用默认安全闸门`,
        ),
      );
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setScanBusy(false);
    }
  };

  const demoHref = `/?demo=1&lang=${lang}`;

  return (
    <div
      data-testid="onboarding-launchpad"
      className="workbench-pane h-full w-full overflow-y-auto px-5 py-4 sm:px-6 sm:py-5"
    >
      <div className="max-w-2xl mx-auto space-y-3.5">
        <div className="flex flex-wrap items-start justify-between gap-2.5 pb-3 hairline-b">
          <div className="space-y-1">
            <h1 className="text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
              {tr(lang, 'Quick Launchpad', '快速启动引导')}
            </h1>
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed max-w-xl">
              {tr(
                lang,
                'No active tasks or worktrees yet. Connect your installed AI coding clients, index your workspace with safety brakes, or tour the interactive sample mission.',
                '当前尚无活跃任务或代码分支。按以下三步接入本机 AI 工具、扫描工作区并开启安全闸门，或直接体验交互式示例任务。',
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onOpenDispatch}
              className="btn-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg accent-btn text-xs font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
              {tr(lang, 'New Task', '派发任务')}
            </button>
            {onOpenTopology && (
              <button
                type="button"
                onClick={onOpenTopology}
                className="btn-press inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg ghost-btn text-xs"
              >
                {tr(lang, 'Topology', '空间拓扑')}
              </button>
            )}
          </div>
        </div>

        <div className="space-y-2.5">
          {/* Step 1: Detect & Connect AI Tools */}
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3.5 space-y-2">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <span className="font-mono text-[11px] font-semibold px-2 py-0.5 rounded bg-[var(--bg-solid)] border border-[var(--border-hairline)] text-[var(--sky-accent)] shrink-0">
                  01
                </span>
                <div className="min-w-0">
                  <h2 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                    <PlugZap className="w-3.5 h-3.5 text-[var(--sky-accent)] shrink-0" />
                    <span>{tr(lang, 'Detect & Connect My AI Tools', '检测并一键接入本机 AI 工具')}</span>
                  </h2>
                  <p className="text-[12px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                    {tr(
                      lang,
                      'Inspects local configs for Claude Code, Codex, Cursor, Windsurf, and Antigravity, then writes safe MCP entries with automatic .bak backups.',
                      '自动扫描 Claude Code、Codex、Cursor、Windsurf、Antigravity 等客户端配置，并在备份 .bak 后写入 MCP 入口。',
                    )}
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label={tr(lang, 'Re-detect installed AI tools', '重新检测本机 AI 工具')}
                onClick={() => planQuery.refetch()}
                className="btn-press p-1.5 rounded-md ghost-btn shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${planQuery.isFetching ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {planQuery.isLoading ? (
                <span className="text-[11px] text-[var(--text-muted)]">
                  {tr(lang, 'Detecting local AI clients...', '正在扫描本机 AI 客户端...')}
                </span>
              ) : planQuery.isError ? (
                <span className="text-[11px] text-[var(--status-warn)]">
                  {tr(lang, 'Could not read local client list; click refresh to retry.', '暂时无法读取客户端清单，请点击刷新重试。')}
                </span>
              ) : detectedClients.length === 0 ? (
                <span className="text-[11px] text-[var(--text-muted)]">
                  {tr(lang, 'No pre-configured client files found yet. You can still dispatch tasks or run CLI setup.', '暂未检测到已有客户端配置文件，你仍可直接派发任务或使用 CLI 向导。')}
                </span>
              ) : (
                detectedClients.map((client) => (
                  <span
                    key={client.id}
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-[var(--bg-solid)] border border-[var(--border-hairline)] text-[11px] font-mono text-[var(--text-primary)]"
                  >
                    <span className="w-1.5 h-1.5 rounded-sm bg-[var(--status-ok)]" />
                    <span>{client.name || client.id}</span>
                  </span>
                ))
              )}
            </div>

            {planQuery.data?.ephemeral_npx_warning && (
              <p className="text-[11px] text-[var(--status-warn)] bg-[var(--status-warn-bg)] px-2.5 py-1.5 rounded-md">
                {planQuery.data.ephemeral_npx_warning}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                data-action="launchpad-connect-tools"
                disabled={connectBusy || planQuery.isLoading}
                onClick={handleConnectTools}
                className="btn-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg sky-btn text-xs font-medium disabled:opacity-50"
              >
                <PlugZap className="w-3.5 h-3.5" />
                {connectBusy
                  ? tr(lang, 'Connecting...', '正在接入...')
                  : tr(lang, 'Connect Detected Tools', '接入已检测工具')}
              </button>
              {connectedCount !== null && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--status-ok)]">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {tr(lang, `${connectedCount} client(s) synced`, `已同步 ${connectedCount} 个客户端`)}
                </span>
              )}
            </div>
          </section>

          {/* Step 2: Scan Workspace & Enable Safety Brakes */}
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3.5 space-y-2">
            <div className="flex items-start gap-3">
              <span className="font-mono text-[11px] font-semibold px-2 py-0.5 rounded bg-[var(--bg-solid)] border border-[var(--border-hairline)] text-[var(--sky-accent)] shrink-0">
                02
              </span>
              <div className="min-w-0">
                <h2 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                  <FolderSearch className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
                  <span>{tr(lang, 'Scan Workspace & Enable Safety Brakes', '扫描工作区图谱并开启安全闸门')}</span>
                </h2>
                <p className="text-[12px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                  {tr(
                    lang,
                    'Indexes module dependencies for PageRank blast-radius analysis, seeds project memory, and activates default secret/fanout safety brakes.',
                    '建立代码模块依赖与 PageRank 影响面索引，初始化项目记忆，并自动开启密钥与扇出安全闸门。',
                  )}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                data-action="launchpad-bootstrap"
                disabled={scanBusy}
                onClick={handleBootstrap}
                className="btn-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg accent-btn text-xs font-medium disabled:opacity-50"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                {scanBusy
                  ? tr(lang, 'Scanning workspace...', '正在扫描工作区...')
                  : tr(lang, 'Scan Workspace & Enable Safety Brakes', '扫描工作区并开启安全闸门')}
              </button>
              {scanResult && (
                <span className="inline-flex items-center gap-1.5 text-[11px] font-mono text-[var(--status-ok)]">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  {tr(
                    lang,
                    `${scanResult.total_assets_scanned || 0} files indexed | ${scanResult.projects_scanned || 0} repos | ${scanResult.brakes_added ?? 0} brakes added`,
                    `已索引 ${scanResult.total_assets_scanned || 0} 文件 | ${scanResult.projects_scanned || 0} 仓库 | 新增 ${scanResult.brakes_added ?? 0} 个闸门`,
                  )}
                </span>
              )}
            </div>
          </section>

          {/* Step 3: Explore Interactive Sample Mission */}
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-3.5 space-y-2">
            <div className="flex items-start gap-3">
              <span className="font-mono text-[11px] font-semibold px-2 py-0.5 rounded bg-[var(--bg-solid)] border border-[var(--border-hairline)] text-[var(--sky-accent)] shrink-0">
                03
              </span>
              <div className="min-w-0">
                <h2 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                  <Compass className="w-3.5 h-3.5 text-[var(--sky-accent)] shrink-0" />
                  <span>{tr(lang, 'Explore Interactive Sample Mission', '体验完整交互式示例任务')}</span>
                </h2>
                <p className="text-[12px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                  {tr(
                    lang,
                    'Test-drive multi-agent diffs, line-anchored comments, Dagre topology, checkpoint forks, and AI governance inside a live resettable sandbox.',
                    '无需等待真实任务，立即在可重置的交互沙盒中体验多 Agent 代码 Diff、行级批注、空间拓扑、检查点分叉与 AI 治理。',
                  )}
                </p>
              </div>
            </div>

            <div className="pt-1">
              <a
                href={demoHref}
                data-action="launchpad-open-demo"
                className="btn-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg ghost-btn text-xs font-medium text-[var(--text-primary)]"
              >
                <span>{tr(lang, 'Explore Interactive Sample Mission', '打开交互式示例 (?demo=1)')}</span>
                <ArrowUpRight className="w-3.5 h-3.5 text-[var(--sky-accent)]" />
              </a>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
