import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Filter,
  GitBranch,
  MessageSquare,
  Network,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  UserMinus,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { ActionButton, Badge, DataTable, EmptyState, KeyValueGrid, Panel, StatTile, TabBar, type Tone } from './ui';
import {
  admitSwarm,
  claimSwarmTicket,
  createSwarmRun,
  fetchSwarmReplay,
  fetchSwarmRun,
  fetchSwarmRuns,
  isStaticDemoMode,
  landSwarmTicket,
  monitorSwarmRun,
  mutateSwarmMember,
  postSwarmMessage,
  submitSwarmReview,
  verifySwarmTicket,
} from '../lib/api';
import { useApiAction } from '../lib/hooks';
import { formatRelativeTime, formatStateLabel, type Lang, tr } from '../lib/i18n';
import type {
  SwarmAdmitResponse,
  SwarmMember,
  SwarmMentionEdge,
  SwarmMentionGraph,
  SwarmMentionNode,
  SwarmPost,
  SwarmPostKind,
  SwarmRunDetail,
  SwarmTicket,
} from '../lib/types';

type SwarmSubView = 'board' | 'roster' | 'graph';

const POST_KINDS: readonly SwarmPostKind[] = [
  'signal', 'brief', 'question', 'handoff', 'verify', 'decision', 'monitor_nudge', 'quota_swap', 'salvage',
];
const PROVIDERS = ['codex', 'claude', 'agy', 'dsh'] as const;
const PROVIDER_FAMILIES: Record<string, string> = {
  codex: 'openai',
  claude: 'anthropic',
  agy: 'google',
  dsh: 'linux-pool',
  muse: 'muse',
  kernel: 'kernel',
};
const TICKET_STAGES = ['open', 'claimed', 'in_review', 'verified', 'landed'] as const;
const MEMBER_GROUPS = [
  { key: 'working', en: 'Working', zh: '执行中', tone: 'ok' as Tone },
  { key: 'waiting', en: 'Waiting (0 tok)', zh: '休眠待命 (0 tok)', tone: 'info' as Tone },
  { key: 'quota_paused', en: 'Quota Paused', zh: '额度暂停', tone: 'warn' as Tone },
  { key: 'retired', en: 'Retired', zh: '已退役', tone: 'neutral' as Tone },
] as const;

const BOX = 'rounded-xl p-3 bg-[var(--bg-subtle)] border border-[var(--border-hairline)]';
const INP = 'px-2.5 py-1.5 rounded-lg text-xs bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-[var(--text-primary)]';

function postKindTone(kind: string): Tone {
  switch (kind) {
    case 'verify':
      return 'ok';
    case 'monitor_nudge':
    case 'quota_swap':
    case 'salvage':
      return 'warn';
    case 'handoff':
    case 'brief':
      return 'sky';
    case 'decision':
      return 'info';
    default:
      return 'neutral';
  }
}

function ticketTone(status: string): Tone {
  switch (status) {
    case 'landed':
      return 'ok';
    case 'verified':
      return 'sky';
    case 'in_review':
      return 'warn';
    case 'claimed':
      return 'info';
    case 'failed':
    case 'blocked':
      return 'err';
    default:
      return 'neutral';
  }
}

function livenessTone(status: string): Tone {
  if (status === 'healthy') return 'ok';
  if (status === 'degraded') return 'warn';
  if (status === 'stalled') return 'err';
  return 'neutral';
}

function livenessValueClass(status: string): string {
  if (status === 'healthy') return 'text-[var(--status-ok)]';
  if (status === 'degraded') return 'text-[var(--status-warn)]';
  if (status === 'stalled') return 'text-[var(--status-err)]';
  return 'text-[var(--text-primary)]';
}

function isCrossFamily(assigneeProvider: string | undefined, verifierProvider: string | undefined): boolean | null {
  if (!assigneeProvider || !verifierProvider) return null;
  const fa = PROVIDER_FAMILIES[assigneeProvider.toLowerCase()] || assigneeProvider.toLowerCase();
  const fv = PROVIDER_FAMILIES[verifierProvider.toLowerCase()] || verifierProvider.toLowerCase();
  return fa !== fv;
}

function nodeStrokeColor(state: string): string {
  if (state === 'working') return 'var(--status-ok)';
  if (state === 'quota_paused') return 'var(--status-warn)';
  if (state === 'retired' || state === 'killed') return 'var(--text-muted)';
  return 'var(--sky-accent)';
}

function MentionGraphSvg({
  graph,
  selectedHandle,
  onSelectHandle,
  lang,
}: {
  graph: SwarmMentionGraph;
  selectedHandle: string | null;
  onSelectHandle: (handle: string) => void;
  lang: Lang;
}) {
  const roleOrder: Record<string, number> = { coordinator: 0, author: 1, researcher: 2, verifier: 3, monitor: 4 };
  const orderedNodes = useMemo(
    () => [...graph.nodes].sort((a, b) => (roleOrder[a.role] ?? 5) - (roleOrder[b.role] ?? 5) || a.handle.localeCompare(b.handle)),
    [graph.nodes],
  );

  const width = 680;
  const height = 380;
  const cx = width / 2;
  const cy = height / 2;
  const radius = orderedNodes.length <= 2 ? 105 : orderedNodes.length <= 6 ? 132 : 142;
  const nodeR = 26;

  const coords = useMemo(() => {
    const map = new Map<string, { x: number; y: number; node: SwarmMentionNode }>();
    const count = orderedNodes.length;
    orderedNodes.forEach((node, idx) => {
      if (count === 1) {
        map.set(node.handle, { x: cx, y: cy, node });
        return;
      }
      const angle = -Math.PI / 2 + (idx / count) * Math.PI * 2;
      map.set(node.handle, {
        x: Math.round((cx + Math.cos(angle) * radius) * 10) / 10,
        y: Math.round((cy + Math.sin(angle) * radius) * 10) / 10,
        node,
      });
    });
    return map;
  }, [orderedNodes, cx, cy, radius]);

  const pairSet = useMemo(() => new Set(graph.edges.map((e) => `${e.from}->${e.to}`)), [graph.edges]);
  const latestSender = graph.latest_post?.sender || null;
  const latestPostId = graph.latest_post?.post_id ?? -1;

  if (orderedNodes.length === 0) {
    return (
      <EmptyState
        compact
        description={tr(lang, 'No members or mentions recorded in this swarm yet.', '当前蜂群暂无成员或 @提及 关系图谱。')}
      />
    );
  }

  return (
    <div className="rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-hidden">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-auto block select-none"
        role="img"
        aria-label={tr(lang, 'Swarm mention directed graph', '蜂群 @提及 有向关系图')}
      >
        <defs>
          <marker id="swarm-arrow-base" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--text-muted)" />
          </marker>
          <marker id="swarm-arrow-active" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--sky-accent)" />
          </marker>
        </defs>

        <circle cx={cx} cy={cy} r={radius} fill="none" stroke="var(--border-hairline)" strokeDasharray="4 5" strokeWidth={1} />

        {graph.edges.map((edge) => {
          const src = coords.get(edge.from);
          const dst = coords.get(edge.to);
          if (!src || !dst || edge.from === edge.to) return null;
          const dx = dst.x - src.x;
          const dy = dst.y - src.y;
          const dist = Math.hypot(dx, dy) || 1;
          const ux = dx / dist;
          const uy = dy / dist;
          const sx = src.x + ux * (nodeR + 4);
          const sy = src.y + uy * (nodeR + 4);
          const tx = dst.x - ux * (nodeR + 10);
          const ty = dst.y - uy * (nodeR + 10);
          const hasReverse = pairSet.has(`${edge.to}->${edge.from}`);
          const curve = hasReverse ? 28 : 14;
          const mx = (sx + tx) / 2 - uy * curve;
          const my = (sy + ty) / 2 + ux * curve;
          const pillX = 0.25 * sx + 0.5 * mx + 0.25 * tx;
          const pillY = 0.25 * sy + 0.5 * my + 0.25 * ty;

          const isLatestEdge = edge.last_post_id === latestPostId;
          const isSelectedEdge = selectedHandle != null && (edge.from === selectedHandle || edge.to === selectedHandle);
          const active = isLatestEdge || isSelectedEdge;
          const strokeWidth = Math.min(4.2, 1.4 + edge.weight * 0.55);

          return (
            <g key={`${edge.from}->${edge.to}`} opacity={selectedHandle && !active ? 0.35 : 0.95}>
              <title>{`${edge.from} -> ${edge.to} | weight ${edge.weight} | kinds: ${edge.kinds.join(', ')}`}</title>
              <path
                d={`M ${sx} ${sy} Q ${mx} ${my} ${tx} ${ty}`}
                fill="none"
                stroke={active ? 'var(--sky-accent)' : 'var(--text-muted)'}
                strokeWidth={active ? strokeWidth + 0.5 : strokeWidth}
                strokeOpacity={active ? 0.95 : 0.55}
                markerEnd={active ? 'url(#swarm-arrow-active)' : 'url(#swarm-arrow-base)'}
              />
              <rect
                x={pillX - 13}
                y={pillY - 9}
                width={26}
                height={18}
                rx={9}
                fill={active ? 'var(--sky-accent)' : 'var(--bg-solid)'}
                stroke={active ? 'var(--sky-accent)' : 'var(--border-strong)'}
                strokeWidth={1}
              />
              <text
                x={pillX}
                y={pillY + 3.5}
                textAnchor="middle"
                fontSize={10}
                fontWeight={600}
                className="font-mono"
                fill={active ? '#ffffff' : 'var(--text-primary)'}
              >
                {edge.weight}
              </text>
            </g>
          );
        })}

        {orderedNodes.map((node) => {
          const pos = coords.get(node.handle);
          if (!pos) return null;
          const isLatest = latestSender === node.handle;
          const isSelected = selectedHandle === node.handle;
          const isRetired = node.state === 'retired' || node.state === 'killed';
          const stroke = nodeStrokeColor(node.state);

          return (
            <g
              key={node.handle}
              role="button"
              tabIndex={0}
              aria-label={`@${node.handle} (${node.role}, ${node.provider}, ${node.state})`}
              onClick={() => onSelectHandle(node.handle)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectHandle(node.handle);
                }
              }}
              className="cursor-pointer focus:outline-none"
              opacity={isRetired && !isSelected ? 0.65 : 1}
            >
              {(isLatest || isSelected) && (
                <circle
                  cx={pos.x}
                  cy={pos.y}
                  r={nodeR + 6}
                  fill="none"
                  stroke="var(--sky-accent)"
                  strokeWidth={isSelected ? 2.2 : 1.5}
                  strokeOpacity={isSelected ? 0.9 : 0.55}
                />
              )}
              <circle
                cx={pos.x}
                cy={pos.y}
                r={nodeR}
                fill="var(--bg-solid)"
                stroke={stroke}
                strokeWidth={isSelected || isLatest ? 2.4 : 1.8}
                strokeDasharray={isRetired ? '4 3' : undefined}
              />
              <text
                x={pos.x}
                y={pos.y - 2}
                textAnchor="middle"
                fontSize={10}
                fontWeight={700}
                className="font-mono"
                fill="var(--text-primary)"
              >
                {node.handle.slice(0, 10)}
              </text>
              <text
                x={pos.x}
                y={pos.y + 11}
                textAnchor="middle"
                fontSize={9}
                className="font-mono"
                fill="var(--text-muted)"
              >
                {`${node.provider} (${node.posts_sent})`}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function SwarmBoardPanel({ lang, theme: _theme }: { lang: Lang; theme: 'dark' | 'light' }) {
  const qc = useQueryClient();
  const { run, busyKey } = useApiAction();
  const demoHref = isStaticDemoMode() ? undefined : `/?demo=1&lang=${lang}#govern`;

  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [subView, setSubView] = useState<SwarmSubView>('board');

  // Admit & Create collapsible state
  const [admitOpen, setAdmitOpen] = useState(false);
  const [admitTitle, setAdmitTitle] = useState('');
  const [admitGoal, setAdmitGoal] = useState('');
  const [admitFilesRaw, setAdmitFilesRaw] = useState('src/auth/jwt.mjs, src/auth/session.mjs, src/billing/ledger.mjs, test/auth.test.mjs');
  const [admitMaxWorkers, setAdmitMaxWorkers] = useState(4);
  const [admitResult, setAdmitResult] = useState<SwarmAdmitResponse | null>(null);

  // Board filters & composer state
  const [memberFilter, setMemberFilter] = useState<string>('all');
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [postSender, setPostSender] = useState<string>('coordinator');
  const [postKind, setPostKind] = useState<SwarmPostKind>('signal');
  const [postTicketId, setPostTicketId] = useState<string>('');
  const [postBody, setPostBody] = useState<string>('');

  // Roster swap provider selection per handle
  const [swapTargets, setSwapTargets] = useState<Record<string, string>>({});

  // Mention graph replay & node selection
  const [replayUpTo, setReplayUpTo] = useState<number | null>(null);
  const [selectedGraphHandle, setSelectedGraphHandle] = useState<string | null>(null);

  const runsQ = useQuery({
    queryKey: ['v7-swarm-runs'],
    queryFn: fetchSwarmRuns,
    refetchInterval: 5000,
  });

  const runs = runsQ.data?.runs || [];
  const activeRunId = selectedRunId && runs.some((r) => r.swarm_id === selectedRunId)
    ? selectedRunId
    : (runs[0]?.swarm_id || '');

  useEffect(() => {
    setReplayUpTo(null);
    setSelectedGraphHandle(null);
    setMemberFilter('all');
    setKindFilter('all');
    setPostTicketId('');
  }, [activeRunId]);

  const listDetached = Boolean(runsQ.data?.detached || runsQ.data?.status === 'detached');

  const activeRunSummary = runs.find((r) => r.swarm_id === activeRunId) || null;
  const detailReader = memberFilter !== 'all' ? memberFilter : (activeRunSummary?.coordinator || 'coordinator');

  const detailQ = useQuery({
    queryKey: ['v7-swarm-run', activeRunId, detailReader],
    queryFn: () => fetchSwarmRun(activeRunId, { reader: detailReader, limit: 150 }),
    enabled: Boolean(activeRunId) && !listDetached,
    refetchInterval: 4000,
    placeholderData: (prev) => (prev?.swarm?.swarm_id === activeRunId ? prev : undefined),
  });

  const detailDetached = Boolean(detailQ.data?.detached || detailQ.data?.status === 'detached');
  const isDetached = listDetached || detailDetached;
  const swarm: SwarmRunDetail | null = detailQ.data?.swarm?.swarm_id === activeRunId ? detailQ.data.swarm : null;

  const replayQ = useQuery({
    queryKey: ['v7-swarm-replay', activeRunId, replayUpTo],
    queryFn: () => fetchSwarmReplay(activeRunId, replayUpTo ?? undefined),
    enabled: Boolean(activeRunId) && replayUpTo !== null && subView === 'graph' && !isDetached,
    placeholderData: (prev) => (prev?.swarm_id === activeRunId ? prev : undefined),
  });

  const invalidateSwarm = () => {
    qc.invalidateQueries({ queryKey: ['v7-swarm-runs'] });
    if (activeRunId) {
      qc.invalidateQueries({ queryKey: ['v7-swarm-run', activeRunId] });
      qc.invalidateQueries({ queryKey: ['v7-swarm-replay', activeRunId] });
    }
  };

  // Keep postSender synced to valid member
  useEffect(() => {
    if (!swarm) return;
    const handles = swarm.members.filter((m) => m.state !== 'retired' && m.state !== 'killed').map((m) => m.handle);
    if (handles.length > 0 && !handles.includes(postSender)) {
      setPostSender(handles.includes(swarm.coordinator) ? swarm.coordinator : handles[0]);
    }
  }, [swarm, postSender]);

  const membersByHandle = useMemo(() => {
    const map = new Map<string, SwarmMember>();
    for (const m of swarm?.members || []) map.set(m.handle, m);
    return map;
  }, [swarm?.members]);

  const filteredPosts = useMemo(() => {
    const posts = swarm?.board?.posts || [];
    return posts.filter((p) => {
      if (memberFilter !== 'all' && p.sender !== memberFilter && !p.mentions.includes(memberFilter)) return false;
      if (kindFilter !== 'all' && p.kind !== kindFilter) return false;
      return true;
    });
  }, [swarm?.board?.posts, memberFilter, kindFilter]);

  const firstUnreadPostId = useMemo(() => {
    const boundary = swarm?.board?.unread_boundary_post_id || 0;
    if (boundary <= 0) return null;
    const hit = filteredPosts.find((p) => p.post_id > boundary);
    return hit ? hit.post_id : null;
  }, [filteredPosts, swarm?.board?.unread_boundary_post_id]);

  const groupedMembers = useMemo(() => {
    const map: Record<string, SwarmMember[]> = { working: [], waiting: [], quota_paused: [], retired: [] };
    for (const m of swarm?.members || []) {
      const bucket = m.state === 'killed' ? 'retired' : (map[String(m.state)] ? String(m.state) : 'waiting');
      map[bucket].push(m);
    }
    return map;
  }, [swarm?.members]);

  const ticketStageCounts = useMemo(() => {
    const counts: Record<string, number> = { open: 0, claimed: 0, in_review: 0, verified: 0, landed: 0 };
    for (const t of swarm?.tickets || []) {
      if (t.status in counts) counts[t.status] += 1;
    }
    return counts;
  }, [swarm?.tickets]);

  const handleRunAdmit = () => {
    const candidateFiles = admitFilesRaw.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean);
    if (!admitGoal.trim() && candidateFiles.length === 0) {
      toast.error(tr(lang, 'Enter a goal or comma-separated file paths first.', '请先输入目标描述或逗号分隔的候选文件路径。'));
      return;
    }
    void run(
      () => admitSwarm({ goal: admitGoal.trim() || 'Parallel refactor evaluation', candidate_files: candidateFiles, max_workers: admitMaxWorkers }),
      {
        key: 'swarm-admit',
        onSuccess: (res) => {
          setAdmitResult(res);
          toast.success(
            res.should_swarm
              ? tr(lang, `Admitted: ${res.shards.length} disjoint shards ready`, `准入通过：已切分 ${res.shards.length} 个零重叠分片`)
              : tr(lang, `Guardrail: prefer ${res.recommended_mode} mode`, `耦合门禁建议采用 ${res.recommended_mode} 模式`),
          );
        },
      },
    );
  };

  const handleCreateSwarm = () => {
    const title = admitTitle.trim() || admitGoal.trim().slice(0, 60) || tr(lang, 'New Swarm Run', '新建蜂群运行');
    const goal = admitGoal.trim() || title;
    const mode = admitResult?.recommended_mode || 'swarm';
    const shards = admitResult?.should_swarm ? admitResult.shards : undefined;
    void run(
      () => createSwarmRun({ title, goal, mode, shards }),
      {
        key: 'swarm-create',
        success: (res) => (res.detached
          ? tr(lang, 'Swarm Cortex is detached; re-enable the pack to create runs.', '蜂群中枢处于 DETACHED 状态，启用模块后方可创建运行。')
          : tr(lang, `Created swarm ${res.swarm?.swarm_id || title}`, `已创建蜂群 ${res.swarm?.swarm_id || title}`)),
        onSuccess: (res) => {
          if (res.detached) return;
          if (res.swarm?.swarm_id) setSelectedRunId(res.swarm.swarm_id);
          setAdmitOpen(false);
          setAdmitTitle('');
          setAdmitGoal('');
          setAdmitResult(null);
          invalidateSwarm();
        },
      },
    );
  };

  const handlePost = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRunId || !postBody.trim()) return;
    void run(
      () =>
        postSwarmMessage(activeRunId, {
          sender: postSender,
          kind: postKind,
          body: postBody.trim(),
          ...(postTicketId ? { ticket_id: postTicketId } : {}),
        }),
      {
        key: 'swarm-post',
        success: (res) => {
          const parts: string[] = [tr(lang, `Posted #${res.post?.post_id ?? ''}`, `已发布 #${res.post?.post_id ?? ''}`)];
          if (res.woken_members?.length) parts.push(tr(lang, `woke ${res.woken_members.join(', ')}`, `唤醒 ${res.woken_members.join(', ')}`));
          if (res.skipped_quota_paused?.length) parts.push(tr(lang, `skipped paused: ${res.skipped_quota_paused.join(', ')}`, `跳过额度暂停: ${res.skipped_quota_paused.join(', ')}`));
          if (res.post?.redacted_secrets) parts.push(tr(lang, `redacted ${res.post.redacted_secrets} secret(s)`, `已脱敏 ${res.post.redacted_secrets} 处敏感凭据`));
          return parts.join(' | ');
        },
        onSuccess: () => {
          setPostBody('');
          setReplayUpTo(null);
          invalidateSwarm();
        },
      },
    );
  };

  const handleMonitorNudge = () => {
    if (!activeRunId) return;
    void run(() => monitorSwarmRun(activeRunId, { auto_nudge: true }), {
      key: 'swarm-monitor',
      success: (res) =>
        res.nudge_sent
          ? tr(lang, `@monitor nudged (woke: ${res.woken_members?.join(', ') || 'none'})`, `@monitor 已发出唤醒提醒（唤醒: ${res.woken_members?.join(', ') || '无'}）`)
          : tr(lang, `Liveness: ${res.status} (${res.alerts.length} alert(s), no stall nudge needed)`, `活性检查：${res.status}（${res.alerts.length} 条告警，无需唤醒）`),
      onSuccess: () => invalidateSwarm(),
    });
  };

  const handleMemberAction = (
    member: SwarmMember,
    action: 'swap' | 'salvage' | 'retire',
    overrideProvider?: string,
  ) => {
    if (!activeRunId) return;
    const altProvider = overrideProvider
      || swapTargets[member.handle]
      || PROVIDERS.find((p) => p !== member.provider)
      || 'codex';
    const payload =
      action === 'swap'
        ? { action, handle: member.handle, new_provider: altProvider, reason: 'Operator hot-swap from Cockpit' }
        : action === 'salvage'
          ? { action, handle: member.handle, new_provider: altProvider, progress_summary: `Salvaged ${member.handle} at ${member.compaction_count} compactions keeping worktree.` }
          : { action, handle: member.handle, reason: 'Operator retired from Cockpit' };

    void run(() => mutateSwarmMember(activeRunId, payload), {
      key: `member-${action}-${member.handle}`,
      success: (res) => {
        if (action === 'swap') return tr(lang, `Swapped @${member.handle} -> ${altProvider}`, `已将 @${member.handle} 热切换至 ${altProvider}`);
        if (action === 'salvage') return tr(lang, `Salvaged @${member.handle} -> @${res.replacement?.handle || `${member.handle}-v2`}`, `已抢救接力 @${member.handle} -> @${res.replacement?.handle || `${member.handle}-v2`}`);
        return tr(lang, `Retired @${member.handle}`, `已退役 @${member.handle}`);
      },
      onSuccess: () => invalidateSwarm(),
    });
  };

  const defaultClaimer = useMemo(() => {
    const list = swarm?.members || [];
    return (
      list.find((m) => m.role === 'author' && m.state === 'waiting')?.handle
      || list.find((m) => m.role === 'author' && m.state === 'working')?.handle
      || swarm?.coordinator
      || 'coordinator'
    );
  }, [swarm]);

  const handleTicketClaim = (tk: SwarmTicket) => {
    if (!activeRunId) return;
    void run(() => claimSwarmTicket(activeRunId, { handle: defaultClaimer, ticket_id: tk.ticket_id }), {
      key: `claim-${tk.ticket_id}`,
      success: (res) =>
        res.claimed
          ? tr(lang, `@${defaultClaimer} claimed ${tk.ticket_id}`, `@${defaultClaimer} 已认领 ${tk.ticket_id}`)
          : tr(lang, `Cannot claim ${tk.ticket_id}: ${res.reason || 'blocked'}`, `暂不可认领 ${tk.ticket_id}：${res.reason || '依赖未就绪'}`),
      onSuccess: () => invalidateSwarm(),
    });
  };

  const handleTicketSubmitReview = (tk: SwarmTicket) => {
    if (!activeRunId || !tk.assignee) return;
    void run(
      () => submitSwarmReview(activeRunId, { ticket_id: tk.ticket_id, author: tk.assignee || defaultClaimer, diff_summary: 'Submitted from Swarm Cockpit for cross-family verification.' }),
      {
        key: `review-${tk.ticket_id}`,
        success: tr(lang, `Submitted ${tk.ticket_id} for verification`, `已提交 ${tk.ticket_id} 进入跨家族验真`),
        onSuccess: () => invalidateSwarm(),
      },
    );
  };

  const handleTicketVerify = (tk: SwarmTicket, verdict: 'pass' | 'fail') => {
    if (!activeRunId) return;
    const verifier = tk.verifier || swarm?.members.find((m) => m.role === 'verifier' && m.state !== 'retired')?.handle || 'verifier';
    void run(
      () =>
        verifySwarmTicket(activeRunId, {
          ticket_id: tk.ticket_id,
          verifier,
          verdict,
          summary: verdict === 'pass' ? 'Cross-family checks and diff audit passed.' : 'Rework requested by independent verifier.',
        }),
      {
        key: `verify-${verdict}-${tk.ticket_id}`,
        success: tr(lang, `Recorded ${verdict.toUpperCase()} on ${tk.ticket_id}`, `已记录 ${tk.ticket_id} 验真结果：${verdict.toUpperCase()}`),
        onSuccess: () => invalidateSwarm(),
      },
    );
  };

  const handleTicketLand = (tk: SwarmTicket) => {
    if (!activeRunId) return;
    void run(
      () => landSwarmTicket(activeRunId, { ticket_id: tk.ticket_id, actor: swarm?.coordinator || 'coordinator', rebased_on_main: true }),
      {
        key: `land-${tk.ticket_id}`,
        success: (res) =>
          res.swarm_completed
            ? tr(lang, `Landed ${tk.ticket_id} - swarm completed`, `已合入 ${tk.ticket_id}，全部工单完成`)
            : tr(lang, `Landed verified ticket ${tk.ticket_id}`, `已合入已验真工单 ${tk.ticket_id}`),
        onSuccess: () => invalidateSwarm(),
      },
    );
  };

  if (isDetached) {
    return (
      <Panel
        icon={<Network className="w-4 h-4 text-[var(--sky-accent)]" />}
        title={tr(lang, 'Swarm Cortex & Message Board', '蜂群中枢与协作看板')}
        right={<Badge tone="info" mono>{tr(lang, 'DETACHED', '已卸载')}</Badge>}
      >
        <EmptyState
          title={tr(lang, 'Swarm Cortex pack is detached', 'Swarm Cortex 能力包当前已卸载')}
          description={tr(
            lang,
            'Swarm Cortex is cleanly detached in the active module profile. Other governance views continue normally; re-enable the pack whenever you want multi-agent swarm boards, zero-token sleep/wake, and mention replay.',
            '当前配置已热卸载 Swarm Cortex 能力包，其余治理面板不受影响。需要多智能体蜂群看板、零 Token 休眠唤醒与 @提及 时间回放时可随时重新启用。',
          )}
          action={
            <code className="text-[11px] font-mono px-2.5 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[var(--text-secondary)]">
              collab-hub module enable swarm-cortex
            </code>
          }
          demoHref={demoHref}
          demoLabel={demoHref ? tr(lang, 'Preview in Interactive Demo (?demo=1)', '在交互示例中预览 (?demo=1)') : undefined}
        />
      </Panel>
    );
  }

  const liveGraph: SwarmMentionGraph = swarm?.mention_graph || {
    up_to_post_id: 0, max_post_id: 0, post_count: 0, nodes: [], edges: [], latest_post: null,
  };
  const activeGraph: SwarmMentionGraph = replayUpTo !== null && replayQ.data ? replayQ.data : liveGraph;
  const replayPostIds = (liveGraph.post_ids?.length
    ? liveGraph.post_ids
    : (swarm?.board?.posts || []).map((p) => p.post_id));
  const maxPostId = replayPostIds.length
    ? replayPostIds[replayPostIds.length - 1]
    : (liveGraph.max_post_id || 0);
  const effectiveUpTo = replayUpTo !== null ? replayUpTo : maxPostId;
  const foundReplayIdx = replayPostIds.findIndex((pid) => pid >= effectiveUpTo);
  const replayIdx = replayPostIds.length ? (foundReplayIdx === -1 ? replayPostIds.length - 1 : foundReplayIdx) : 0;
  const maxReplayIdx = Math.max(0, replayPostIds.length - 1);

  const inspectorHandle = selectedGraphHandle || activeGraph.latest_post?.sender || activeGraph.nodes[0]?.handle || null;
  const inspectorNode = activeGraph.nodes.find((n) => n.handle === inspectorHandle) || null;
  const inspectorOut: SwarmMentionEdge[] = inspectorHandle ? activeGraph.edges.filter((e) => e.from === inspectorHandle) : [];
  const inspectorIn: SwarmMentionEdge[] = inspectorHandle ? activeGraph.edges.filter((e) => e.to === inspectorHandle) : [];

  const subTabs = [
    { id: 'board' as SwarmSubView, icon: MessageSquare, label: tr(lang, 'Board', '消息看板'), badge: swarm?.board?.posts?.length ?? 0 },
    { id: 'roster' as SwarmSubView, icon: Users, label: tr(lang, 'Roster & Tickets', '成员与工单'), badge: `${swarm?.members?.length ?? 0}/${swarm?.tickets?.length ?? 0}` },
    { id: 'graph' as SwarmSubView, icon: GitBranch, label: tr(lang, 'Mention Graph & Replay', '提及图谱与回放'), badge: activeGraph.edges.length },
  ];

  return (
    <div className="space-y-4">
      {/* Compact KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatTile
          compact
          label={tr(lang, 'Liveness Watchdog', '活性哨兵状态')}
          value={swarm ? formatStateLabel(lang, swarm.liveness.status) : tr(lang, 'Idle', '待命')}
          valueClass={swarm ? livenessValueClass(swarm.liveness.status) : 'text-[var(--text-primary)]'}
          sub={swarm
            ? tr(lang, `silent ${swarm.liveness.silent_sec}s | ${swarm.liveness.alerts.length} alert(s)`, `静默 ${swarm.liveness.silent_sec}s | ${swarm.liveness.alerts.length} 条告警`)
            : tr(lang, 'Zero-token @monitor ready', '零 Token @monitor 就绪')}
        />
        <StatTile
          compact
          label={tr(lang, 'Sleep & Wake Pool', '休眠 / 唤醒成员池')}
          value={swarm ? `${swarm.liveness.working_count}W / ${swarm.liveness.waiting_count}I / ${swarm.liveness.quota_paused_count}P` : '0W / 0I / 0P'}
          sub={tr(lang, 'Waiting = 0 tok | quota never auto-woken', '休眠 0 Token | 额度暂停禁止误唤醒')}
        />
        <StatTile
          compact
          label={tr(lang, 'Ticket Pipeline', '工单流水线进度')}
          value={swarm ? `${ticketStageCounts.landed} / ${swarm.tickets.length}` : '0 / 0'}
          sub={tr(
            lang,
            `${ticketStageCounts.open} open | ${ticketStageCounts.in_review} review | ${ticketStageCounts.verified} verified`,
            `待认领 ${ticketStageCounts.open} | 评审 ${ticketStageCounts.in_review} | 已验真 ${ticketStageCounts.verified}`,
          )}
        />
        <StatTile
          compact
          label={tr(lang, 'Board Signals', '看板信号与未读')}
          value={swarm ? `${swarm.board.posts.length}` : '0'}
          sub={swarm
            ? tr(lang, `${swarm.board.unread_count} unread | max ${swarm.max_compactions} compactions`, `未读 ${swarm.board.unread_count} 条 | 压缩红线 ${swarm.max_compactions}`)
            : tr(lang, 'Append-only + AgentLeak scrub', '追加式看板 + AgentLeak 脱敏')}
        />
      </div>

      {/* Swarm Run Selector + Admit & Create Collapsible Bar */}
      <section className="paper-card rounded-2xl p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
            <Network className="w-4 h-4 text-[var(--sky-accent)] shrink-0" />
            <select
              aria-label={tr(lang, 'Select Swarm Run', '选择蜂群运行')}
              value={activeRunId}
              onChange={(e) => setSelectedRunId(e.target.value)}
              disabled={runs.length === 0}
              className={`${INP} min-w-[230px] max-w-md font-medium`}
            >
              {runs.length === 0 ? (
                <option value="">{tr(lang, 'No swarm runs yet', '暂无蜂群运行记录')}</option>
              ) : (
                runs.map((r) => (
                  <option key={r.swarm_id} value={r.swarm_id}>
                    {`[${r.status}] ${r.title} (${r.swarm_id})`}
                  </option>
                ))
              )}
            </select>
            {swarm && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone="sky" mono>{swarm.mode}</Badge>
                <Badge tone={livenessTone(swarm.liveness.status)} mono>{formatStateLabel(lang, swarm.status)}</Badge>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {swarm && (
              <ActionButton
                variant="ghost"
                size="sm"
                icon={<Radio className="w-3.5 h-3.5 text-[var(--sky-accent)]" />}
                busy={busyKey === 'swarm-monitor'}
                onClick={handleMonitorNudge}
              >
                {tr(lang, '@monitor Nudge', '@monitor 活性巡检')}
              </ActionButton>
            )}
            <ActionButton
              variant="ghost"
              size="sm"
              icon={<RefreshCw className="w-3.5 h-3.5" />}
              onClick={invalidateSwarm}
              aria-label={tr(lang, 'Refresh swarm state', '刷新蜂群状态')}
            >
              {tr(lang, 'Refresh', '刷新')}
            </ActionButton>
            <ActionButton
              variant={admitOpen ? 'sky' : 'accent'}
              size="sm"
              aria-expanded={admitOpen}
              icon={admitOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              onClick={() => setAdmitOpen((v) => !v)}
            >
              {tr(lang, 'Admit & Create', '准入评估与创建')}
            </ActionButton>
          </div>
        </div>

        {swarm?.goal && (
          <p className="text-xs text-[var(--text-secondary)] leading-relaxed">{swarm.goal}</p>
        )}

        {/* Collapsible Dual-Graph Admission Advisor & Swarm Creator */}
        {admitOpen && (
          <div className={`${BOX} space-y-3`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-[var(--sky-accent)]" />
                <span>{tr(lang, 'Dual-Graph Admission Advisor & Swarm Creator', '双图耦合准入评估与蜂群创建器')}</span>
              </div>
              <span className="text-[11px] font-mono text-[var(--text-muted)]">
                {tr(lang, 'Blocks costly fan-out on coupled single-file tasks', '自动拦截高耦合任务盲目铺开')}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
              <input
                aria-label={tr(lang, 'Swarm title', '蜂群标题')}
                value={admitTitle}
                onChange={(e) => setAdmitTitle(e.target.value)}
                placeholder={tr(lang, 'Swarm title (e.g. Auth + Billing Refactor)', '蜂群标题（如：鉴权与计费并行重构）')}
                className={`md:col-span-4 ${INP}`}
              />
              <input
                aria-label={tr(lang, 'Swarm goal', '蜂群目标')}
                value={admitGoal}
                onChange={(e) => setAdmitGoal(e.target.value)}
                placeholder={tr(lang, 'Goal (mention bug/race/audit to suggest boost mode)...', '任务目标（含 bug/race/audit 等关键词时评估 boost 模式）...')}
                className={`md:col-span-6 ${INP}`}
              />
              <select
                aria-label={tr(lang, 'Max workers', '最大并行 Worker 数')}
                value={admitMaxWorkers}
                onChange={(e) => setAdmitMaxWorkers(Number(e.target.value))}
                className={`md:col-span-2 ${INP}`}
              >
                {[2, 3, 4, 5, 6, 8].map((n) => (
                  <option key={n} value={n}>{tr(lang, `Max ${n} workers`, `最多 ${n} 并发`)}</option>
                ))}
              </select>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                aria-label={tr(lang, 'Comma-separated candidate files', '逗号分隔的候选文件路径')}
                value={admitFilesRaw}
                onChange={(e) => setAdmitFilesRaw(e.target.value)}
                placeholder={tr(lang, 'Comma-separated file paths: src/auth/jwt.mjs, src/billing/ledger.mjs, test/auth.test.mjs', '输入逗号分隔的文件路径：src/auth/jwt.mjs, src/billing/ledger.mjs, test/auth.test.mjs')}
                className={`flex-1 font-mono ${INP}`}
              />
              <div className="flex items-center gap-1.5 shrink-0">
                <ActionButton variant="sky" size="sm" busy={busyKey === 'swarm-admit'} onClick={handleRunAdmit}>
                  {tr(lang, 'Evaluate Admission', '运行准入评估')}
                </ActionButton>
                <ActionButton variant="emerald" size="sm" busy={busyKey === 'swarm-create'} onClick={handleCreateSwarm}>
                  {tr(lang, 'Create Swarm', '创建蜂群')}
                </ActionButton>
              </div>
            </div>

            {admitResult && (
              <div className="rounded-lg p-3 bg-[var(--bg-solid)] border border-[var(--border-hairline)] space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge tone={admitResult.should_swarm ? 'ok' : 'warn'} mono>
                      {admitResult.should_swarm
                        ? tr(lang, 'SWARM ADMITTED', '准入通过：允许并发')
                        : tr(lang, `PREFER ${admitResult.recommended_mode.toUpperCase()}`, `建议 ${admitResult.recommended_mode.toUpperCase()} 模式`)}
                    </Badge>
                    {admitResult.verifier && (
                      <Badge tone="sky" mono>
                        {tr(lang, `Cross-family @${admitResult.verifier.handle} (${admitResult.verifier.provider})`, `跨家族验真 @${admitResult.verifier.handle} (${admitResult.verifier.provider})`)}
                      </Badge>
                    )}
                    {admitResult.monitor && (
                      <Badge tone="neutral" mono>{tr(lang, '@monitor (0 tok)', '@monitor (0 tok 哨兵)')}</Badge>
                    )}
                  </div>
                </div>
                <KeyValueGrid
                  cols={4}
                  items={[
                    { label: tr(lang, 'Files', '文件数'), value: admitResult.file_count },
                    { label: tr(lang, 'Coupling Edges', '耦合边'), value: admitResult.edge_count },
                    { label: tr(lang, 'Disjoint Clusters', '独立簇'), value: admitResult.disjoint_clusters },
                    { label: tr(lang, 'Coupling Ratio', '跨簇耦合率'), value: `${(admitResult.coupling_ratio * 100).toFixed(0)}%` },
                  ]}
                />
                <p className="text-xs text-[var(--text-secondary)]">{admitResult.rationale}</p>
                {admitResult.shards.length > 0 && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {admitResult.shards.map((sh) => (
                      <div key={sh.handle} className="rounded-lg p-2 bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[11px] space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-[var(--text-primary)]">{`@${sh.handle}`}</span>
                          <Badge tone="info" mono>{sh.provider}</Badge>
                        </div>
                        <div className="font-mono text-[10px] text-[var(--text-muted)] break-all">
                          {sh.owned_paths.join(', ')}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Main Content or Empty State */}
      {!swarm ? (
        <Panel>
          <EmptyState
            title={tr(lang, 'No Swarm Runs Active', '暂无活跃蜂群运行')}
            description={tr(
              lang,
              'Use "Admit & Create" above to evaluate file coupling with Dual-Graph Admission and spawn disjoint worker shards with cross-family verification, or explore the interactive offline demo.',
              '点击上方“准入评估与创建”评估文件耦合度并生成零重叠 Worker 分片，或打开离线交互示例体验完整蜂群看板。',
            )}
            action={
              <ActionButton variant="sky" size="sm" onClick={() => setAdmitOpen(true)}>
                {tr(lang, 'Open Admit & Create', '打开准入评估器')}
              </ActionButton>
            }
            demoHref={demoHref}
            demoLabel={demoHref ? tr(lang, 'Open Interactive Demo (?demo=1)', '打开交互式示例 (?demo=1)') : undefined}
          />
        </Panel>
      ) : (
        <div className="space-y-4">
          <TabBar
            items={subTabs}
            value={subView}
            onChange={setSubView}
            ariaLabel={tr(lang, 'Swarm Cockpit subviews', '蜂群驾驶舱子视图')}
            variant="segment"
          />

          {/* SUB-VIEW 1: BOARD */}
          {subView === 'board' && (
            <Panel
              icon={<MessageSquare className="w-4 h-4 text-[var(--sky-accent)]" />}
              title={tr(lang, 'Append-Only Swarm Message Board', '追加式蜂群协作看板')}
              subtitle={tr(lang, 'Zero-token @mention wakeups with inline AgentLeak secret redaction.', '基于 @提及 的零 Token 休眠唤醒，内建 AgentLeak 凭据自动脱敏。')}
              right={
                <div className="flex flex-wrap items-center gap-1.5">
                  <Filter className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <select
                    aria-label={tr(lang, 'Filter by member', '按成员筛选')}
                    value={memberFilter}
                    onChange={(e) => setMemberFilter(e.target.value)}
                    className={INP}
                  >
                    <option value="all">{tr(lang, 'All members', '全部成员')}</option>
                    {swarm.members.map((m) => (
                      <option key={m.handle} value={m.handle}>{`@${m.handle}`}</option>
                    ))}
                  </select>
                  <select
                    aria-label={tr(lang, 'Filter by kind', '按类型筛选')}
                    value={kindFilter}
                    onChange={(e) => setKindFilter(e.target.value)}
                    className={INP}
                  >
                    <option value="all">{tr(lang, 'All kinds', '全部类型')}</option>
                    {POST_KINDS.map((k) => (
                      <option key={k} value={k}>{k}</option>
                    ))}
                  </select>
                </div>
              }
            >
              {/* Active liveness alerts banner */}
              {swarm.liveness.alerts.length > 0 && (
                <div className="rounded-xl p-3 bg-[var(--status-warn-bg)] border border-[var(--border-hairline)] space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-[var(--status-warn)] flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      <span>{tr(lang, `${swarm.liveness.alerts.length} Liveness Alert(s)`, `${swarm.liveness.alerts.length} 条活性告警`)}</span>
                    </div>
                    <ActionButton variant="ghost" size="xs" busy={busyKey === 'swarm-monitor'} onClick={handleMonitorNudge}>
                      {tr(lang, 'Trigger @monitor Nudge', '执行 @monitor 唤醒')}
                    </ActionButton>
                  </div>
                  {swarm.liveness.alerts.map((al, i) => (
                    <div key={`${al.code}-${i}`} className="text-[11px] font-mono text-[var(--text-primary)]">
                      {`[${al.code}] ${al.detail}`}
                    </div>
                  ))}
                </div>
              )}

              {/* Message Stream */}
              {filteredPosts.length === 0 ? (
                <EmptyState
                  compact
                  description={tr(lang, 'No board messages match the current filters.', '当前筛选条件下暂无看板消息。')}
                />
              ) : (
                <div className="space-y-2 max-h-[460px] overflow-y-auto pr-1">
                  {filteredPosts.map((post: SwarmPost) => {
                    const showUnreadDivider = firstUnreadPostId === post.post_id;
                    return (
                      <div key={post.post_id} className="space-y-2">
                        {showUnreadDivider && (
                          <div className="flex items-center gap-2 py-1" role="separator" aria-label={tr(lang, 'New unread messages', '以下为未读新消息')}>
                            <div className="h-px flex-1 bg-[var(--sky-accent)] opacity-50" />
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-[var(--status-info-bg)] text-[var(--sky-accent)]">
                              {tr(lang, 'New', '未读新消息')}
                            </span>
                            <div className="h-px flex-1 bg-[var(--sky-accent)] opacity-50" />
                          </div>
                        )}
                        <article className={`${BOX} space-y-1.5`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-[10px] font-mono text-[var(--text-muted)]">{`#${post.post_id}`}</span>
                              <span className="text-xs font-mono font-semibold text-[var(--text-primary)]">{`@${post.sender}`}</span>
                              <Badge tone={postKindTone(String(post.kind))} mono>{String(post.kind)}</Badge>
                              {post.ticket_id && <Badge tone="neutral" mono>{post.ticket_id}</Badge>}
                              {post.redacted_secrets > 0 && (
                                <Badge tone="warn" mono>
                                  <ShieldAlert className="w-3 h-3 mr-1" />
                                  {tr(lang, `AgentLeak: ${post.redacted_secrets} redacted`, `AgentLeak 已脱敏 ${post.redacted_secrets} 处`)}
                                </Badge>
                              )}
                              {post.taint_level && post.taint_level !== 'clean' && (
                                <Badge tone="err" mono>{`taint:${post.taint_level}`}</Badge>
                              )}
                            </div>
                            <span className="text-[10px] font-mono text-[var(--text-muted)]">
                              {formatRelativeTime(lang, post.created_at)}
                            </span>
                          </div>

                          <p className="text-xs text-[var(--text-primary)] leading-relaxed whitespace-pre-wrap break-words">
                            {post.body}
                          </p>

                          {post.mentions.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1 pt-0.5">
                              {post.mentions.map((m) => (
                                <span
                                  key={m}
                                  className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-[var(--bg-active)] text-[var(--sky-accent)]"
                                >
                                  {`@${m}`}
                                </span>
                              ))}
                            </div>
                          )}
                        </article>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Quick Post Composer */}
              <form onSubmit={handlePost} className="pt-3 border-t border-[var(--border-hairline)] space-y-2">
                <div className="grid grid-cols-2 sm:grid-cols-12 gap-2">
                  <select
                    aria-label={tr(lang, 'Post sender', '发送者')}
                    value={postSender}
                    onChange={(e) => setPostSender(e.target.value)}
                    className={`sm:col-span-3 ${INP} font-mono`}
                  >
                    {swarm.members.filter((m) => m.state !== 'retired' && m.state !== 'killed').map((m) => (
                      <option key={m.handle} value={m.handle}>{`@${m.handle}`}</option>
                    ))}
                  </select>
                  <select
                    aria-label={tr(lang, 'Post kind', '消息类型')}
                    value={postKind}
                    onChange={(e) => setPostKind(e.target.value as SwarmPostKind)}
                    className={`sm:col-span-2 ${INP} font-mono`}
                  >
                    {POST_KINDS.map((k) => (
                      <option key={k} value={k}>{k}</option>
                    ))}
                  </select>
                  <select
                    aria-label={tr(lang, 'Related ticket', '关联工单')}
                    value={postTicketId}
                    onChange={(e) => setPostTicketId(e.target.value)}
                    className={`col-span-2 sm:col-span-3 ${INP} font-mono`}
                  >
                    <option value="">{tr(lang, 'No ticket link', '不关联工单')}</option>
                    {swarm.tickets.map((t) => (
                      <option key={t.ticket_id} value={t.ticket_id}>{t.ticket_id}</option>
                    ))}
                  </select>
                  <div className="col-span-2 sm:col-span-4 flex items-center justify-end text-[10px] font-mono text-[var(--text-muted)]">
                    {tr(lang, 'Use @handle to wake waiting teammates', '输入 @成员名 可唤醒休眠队友')}
                  </div>
                </div>
                <div className="flex gap-2">
                  <input
                    aria-label={tr(lang, 'Board message body', '看板消息正文')}
                    value={postBody}
                    onChange={(e) => setPostBody(e.target.value)}
                    placeholder={tr(lang, 'Post signal, handoff, or @verifier review request...', '发布进展信号、交接说明或 @verifier 验真请求...')}
                    className={`flex-1 ${INP}`}
                  />
                  <ActionButton type="submit" variant="sky" size="sm" icon={<Send className="w-3.5 h-3.5" />} busy={busyKey === 'swarm-post'} disabled={!postBody.trim()}>
                    {tr(lang, 'Post', '发送')}
                  </ActionButton>
                </div>
              </form>
            </Panel>
          )}

          {/* SUB-VIEW 2: ROSTER & TICKETS */}
          {subView === 'roster' && (
            <div className="space-y-4">
              <Panel
                icon={<Users className="w-4 h-4 text-[var(--sky-accent)]" />}
                title={tr(lang, 'Swarm Roster by Lifecycle State', '成员花名册（按生命周期分组）')}
                subtitle={tr(lang, 'Hot-swap provider on quota limits or salvage before compaction drift.', '额度受限时支持保留 Worktree 热切换模型，或在高压缩前抢救接力防漂移。')}
                right={
                  <ActionButton
                    variant="sky"
                    size="xs"
                    icon={<Radio className="w-3 h-3" />}
                    busy={busyKey === 'swarm-monitor'}
                    onClick={handleMonitorNudge}
                  >
                    {tr(lang, '@monitor Nudge', '@monitor 唤醒巡检')}
                  </ActionButton>
                }
              >
                <div className="space-y-3.5">
                  {MEMBER_GROUPS.map((grp) => {
                    const list = groupedMembers[grp.key] || [];
                    return (
                      <div key={grp.key} className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Badge tone={grp.tone}>{tr(lang, grp.en, grp.zh)}</Badge>
                            <span className="text-[11px] font-mono text-[var(--text-muted)]">{list.length}</span>
                          </div>
                        </div>
                        {list.length === 0 ? (
                          <div className="text-[11px] text-[var(--text-muted)] px-2 py-1">
                            {tr(lang, 'None in this state.', '当前无此状态成员。')}
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                            {list.map((m) => {
                              const maxComp = swarm.max_compactions || 28;
                              const ratio = Math.min(100, Math.round((m.compaction_count / Math.max(1, maxComp)) * 100));
                              const barCls =
                                m.compaction_count >= maxComp
                                  ? 'bg-rose-500'
                                  : ratio >= 70
                                    ? 'bg-amber-500'
                                    : 'bg-emerald-500';
                              const canSwap = (m.state === 'waiting' || m.state === 'quota_paused') && m.role !== 'monitor';
                              const canManage = m.state !== 'retired' && m.state !== 'killed' && m.role !== 'monitor';
                              const nextProv = swapTargets[m.handle] || PROVIDERS.find((p) => p !== m.provider) || 'codex';

                              return (
                                <div key={m.handle} className={`${BOX} space-y-2`}>
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="text-xs font-mono font-semibold text-[var(--text-primary)]">{`@${m.handle}`}</span>
                                      <Badge tone="neutral" mono>{String(m.role)}</Badge>
                                      <Badge tone="sky" mono>{m.model ? `${m.provider}/${m.model}` : m.provider}</Badge>
                                    </div>
                                    <span className="text-[10px] font-mono text-[var(--text-muted)]">
                                      {tr(lang, `${m.turns_completed} turns`, `${m.turns_completed} 轮`)}
                                    </span>
                                  </div>

                                  {m.owned_paths.length > 0 && (
                                    <div className="flex flex-wrap gap-1">
                                      {m.owned_paths.map((p) => (
                                        <span key={p} className="px-1.5 py-0.5 rounded bg-[var(--bg-solid)] border border-[var(--border-hairline)] text-[10px] font-mono text-[var(--text-secondary)]">
                                          {p}
                                        </span>
                                      ))}
                                    </div>
                                  )}

                                  {/* Compaction meter */}
                                  <div className="space-y-1">
                                    <div className="flex items-center justify-between text-[10px] font-mono">
                                      <span className="text-[var(--text-muted)]">{tr(lang, 'Compaction Meter', '上下文压缩度')}</span>
                                      <span className={m.compaction_count >= maxComp ? 'text-[var(--status-err)] font-semibold' : 'text-[var(--text-secondary)]'}>
                                        {`${m.compaction_count} / ${maxComp}`}
                                        {m.compaction_count >= maxComp ? ` | ${tr(lang, 'Drift Risk', '漂移风险')}` : ''}
                                      </span>
                                    </div>
                                    <div className="h-1.5 w-full rounded-full bg-[var(--bg-solid)] overflow-hidden">
                                      <div className={`h-full ${barCls}`} style={{ width: `${Math.max(m.compaction_count > 0 ? 6 : 0, ratio)}%` }} />
                                    </div>
                                  </div>

                                  {/* Lifecycle controls */}
                                  {canManage && (
                                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[var(--border-hairline)]">
                                      <div className="flex items-center gap-1.5">
                                        <select
                                          aria-label={tr(lang, `Target provider for ${m.handle}`, `为 ${m.handle} 选择切换目标模型`)}
                                          value={nextProv}
                                          onChange={(e) => setSwapTargets((prev) => ({ ...prev, [m.handle]: e.target.value }))}
                                          disabled={!canSwap}
                                          className="px-2 py-0.5 rounded text-[11px] font-mono bg-[var(--bg-solid)] border border-[var(--border-hairline)] text-[var(--text-primary)] disabled:opacity-45"
                                        >
                                          {PROVIDERS.map((p) => (
                                            <option key={p} value={p}>{p}</option>
                                          ))}
                                        </select>
                                        <ActionButton
                                          variant="sky"
                                          size="xs"
                                          disabled={!canSwap}
                                          busy={busyKey === `member-swap-${m.handle}`}
                                          onClick={() => handleMemberAction(m, 'swap', nextProv)}
                                          title={canSwap ? undefined : tr(lang, 'Only waiting or quota_paused members can hot-swap', '仅休眠或额度暂停的成员可热切换')}
                                        >
                                          {tr(lang, 'Swap Provider', '切换模型')}
                                        </ActionButton>
                                      </div>
                                      <div className="flex items-center gap-1.5">
                                        <ActionButton
                                          variant="ghost"
                                          size="xs"
                                          icon={<RotateCcw className="w-3 h-3" />}
                                          busy={busyKey === `member-salvage-${m.handle}`}
                                          onClick={() => handleMemberAction(m, 'salvage', nextProv)}
                                        >
                                          {tr(lang, 'Salvage', '抢救接力')}
                                        </ActionButton>
                                        <ActionButton
                                          variant="ghost"
                                          size="xs"
                                          icon={<UserMinus className="w-3 h-3" />}
                                          busy={busyKey === `member-retire-${m.handle}`}
                                          onClick={() => handleMemberAction(m, 'retire')}
                                        >
                                          {tr(lang, 'Retire', '退役')}
                                        </ActionButton>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </Panel>

              {/* Ticket Pipeline Table */}
              <Panel
                icon={<Activity className="w-4 h-4 text-[var(--sky-accent)]" />}
                title={tr(lang, 'Ticket Pipeline (open -> claimed -> in_review -> verified -> landed)', '工单流水线（待认领 -> 处理中 -> 待验真 -> 已验真 -> 已合入）')}
                right={
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
                    {TICKET_STAGES.map((st, idx) => (
                      <span key={st} className="inline-flex items-center gap-1">
                        <Badge tone={ticketTone(st)} mono>{`${st}:${ticketStageCounts[st]}`}</Badge>
                        {idx < TICKET_STAGES.length - 1 && <ArrowRight className="w-3 h-3 text-[var(--text-muted)]" />}
                      </span>
                    ))}
                  </div>
                }
                padded={false}
              >
                <DataTable
                  isEmpty={swarm.tickets.length === 0}
                  empty={tr(lang, 'No tickets in this swarm run yet.', '当前蜂群暂无工单。')}
                  headers={[
                    { label: tr(lang, 'Ticket', '工单') },
                    { label: tr(lang, 'Owned Paths & Deps', '独占路径与依赖') },
                    { label: tr(lang, 'Stage', '阶段') },
                    { label: tr(lang, 'Author / Cross-Family Verifier', '作者 / 跨家族验真') },
                    { label: tr(lang, 'Actions', '快捷操作'), className: 'px-3 text-right' },
                  ]}
                  tableClass="text-xs"
                >
                  {swarm.tickets.map((tk) => {
                    const authMember = tk.assignee ? membersByHandle.get(tk.assignee) : undefined;
                    const verMember = tk.verifier ? membersByHandle.get(tk.verifier) : undefined;
                    const verProv = tk.verify_provider || verMember?.provider;
                    const cross = isCrossFamily(authMember?.provider, verProv);

                    return (
                      <tr key={tk.ticket_id} className="hover:bg-[var(--bg-hover)]">
                        <td className="px-3 py-2.5 align-top">
                          <div className="font-mono font-semibold text-[var(--text-primary)]">{tk.ticket_id}</div>
                          <div className="text-[var(--text-secondary)] mt-0.5">{tk.title}</div>
                          <div className="text-[10px] font-mono text-[var(--text-muted)] mt-0.5">
                            {`attempts: ${tk.attempt_count}`}
                            {tk.verify_receipt?.receipt_sha256 ? ` | sha:${tk.verify_receipt.receipt_sha256.slice(0, 10)}` : ''}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 align-top font-mono text-[10px] space-y-1">
                          <div className="flex flex-wrap gap-1">
                            {tk.owned_paths.length > 0 ? tk.owned_paths.map((p) => (
                              <span key={p} className="px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--text-secondary)]">{p}</span>
                            )) : <span className="text-[var(--text-muted)]">*</span>}
                          </div>
                          {tk.depends_on.length > 0 && (
                            <div className="text-[var(--text-muted)]">{`deps: ${tk.depends_on.join(', ')}`}</div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 align-top">
                          <Badge tone={ticketTone(String(tk.status))} mono>{String(tk.status)}</Badge>
                        </td>
                        <td className="px-3 py-2.5 align-top space-y-1">
                          <div className="font-mono text-[11px] text-[var(--text-primary)]">
                            {tk.assignee ? `@${tk.assignee}${authMember ? ` (${authMember.provider})` : ''}` : tr(lang, 'unassigned', '未认领')}
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="font-mono text-[10px] text-[var(--text-muted)]">
                              {`@${tk.verifier || 'verifier'}${verProv ? ` (${verProv})` : ''}`}
                            </span>
                            {cross !== null && (
                              <Badge tone={cross ? 'ok' : 'warn'} mono>
                                {cross ? tr(lang, 'Cross-Family', '跨家族') : tr(lang, 'Same-Family', '同家族')}
                              </Badge>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 align-top text-right">
                          <div className="inline-flex flex-wrap items-center justify-end gap-1">
                            {tk.status === 'open' && (
                              <ActionButton variant="sky" size="xs" busy={busyKey === `claim-${tk.ticket_id}`} onClick={() => handleTicketClaim(tk)}>
                                {tr(lang, 'Claim', '认领')}
                              </ActionButton>
                            )}
                            {tk.status === 'claimed' && tk.assignee && (
                              <ActionButton variant="ghost" size="xs" busy={busyKey === `review-${tk.ticket_id}`} onClick={() => handleTicketSubmitReview(tk)}>
                                {tr(lang, 'Submit Review', '提交评审')}
                              </ActionButton>
                            )}
                            {tk.status === 'in_review' && (
                              <>
                                <ActionButton variant="emerald" size="xs" busy={busyKey === `verify-pass-${tk.ticket_id}`} onClick={() => handleTicketVerify(tk, 'pass')}>
                                  {tr(lang, 'Pass', '通过')}
                                </ActionButton>
                                <ActionButton variant="rose" size="xs" busy={busyKey === `verify-fail-${tk.ticket_id}`} onClick={() => handleTicketVerify(tk, 'fail')}>
                                  {tr(lang, 'Fail', '退回')}
                                </ActionButton>
                              </>
                            )}
                            {tk.status === 'verified' && (
                              <ActionButton variant="sky" size="xs" busy={busyKey === `land-${tk.ticket_id}`} onClick={() => handleTicketLand(tk)}>
                                {tr(lang, 'Land', '合入主干')}
                              </ActionButton>
                            )}
                            {tk.status === 'landed' && (
                              <span className="inline-flex items-center gap-1 text-[11px] font-mono text-[var(--status-ok)]">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                {tr(lang, 'Landed', '已合入')}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </DataTable>
              </Panel>
            </div>
          )}

          {/* SUB-VIEW 3: MENTION GRAPH & TIME-TRAVEL REPLAY */}
          {subView === 'graph' && (
            <Panel
              icon={<GitBranch className="w-4 h-4 text-[var(--sky-accent)]" />}
              title={tr(lang, 'Mention Graph & Time-Travel Replay', '@提及 有向关系图与时间轴回放')}
              subtitle={tr(lang, 'Scrub through board history (#1..latest) to inspect who woke whom.', '拖拽时间轴回放任意历史节点（#1..最新），回溯每次唤醒与交接链路。')}
              right={
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={replayUpTo === null ? 'ok' : 'warn'} mono>
                    {replayUpTo === null
                      ? tr(lang, `Live #${maxPostId}`, `实时 #${maxPostId}`)
                      : tr(lang, `Replay #${effectiveUpTo} / #${maxPostId}`, `回放 #${effectiveUpTo} / #${maxPostId}`)}
                  </Badge>
                  <Badge tone="neutral" mono>
                    {tr(lang, `${activeGraph.post_count} posts | ${activeGraph.edges.length} edges`, `${activeGraph.post_count} 条消息 | ${activeGraph.edges.length} 条边`)}
                  </Badge>
                </div>
              }
            >
              {/* Time-Travel Scrubber */}
              <div className={`${BOX} space-y-2.5`}>
                <div className="flex flex-wrap items-center gap-2">
                  <ActionButton
                    variant="ghost"
                    size="xs"
                    icon={<ChevronLeft className="w-3.5 h-3.5" />}
                    disabled={replayPostIds.length <= 1 || replayIdx <= 0}
                    onClick={() => setReplayUpTo(replayPostIds[Math.max(0, replayIdx - 1)] ?? null)}
                  >
                    {tr(lang, 'Step Back', '上一步')}
                  </ActionButton>
                  <input
                    type="range"
                    aria-label={tr(lang, 'Time-travel post scrubber', '时间轴消息进度条')}
                    min={0}
                    max={maxReplayIdx}
                    value={Math.min(maxReplayIdx, replayIdx)}
                    disabled={replayPostIds.length <= 1}
                    onChange={(e) => {
                      const idx = Number(e.target.value);
                      setReplayUpTo(idx >= maxReplayIdx ? null : (replayPostIds[idx] ?? null));
                    }}
                    className="flex-1 min-w-[160px] accent-[var(--sky-accent)] cursor-pointer"
                  />
                  <ActionButton
                    variant="ghost"
                    size="xs"
                    icon={<ChevronRight className="w-3.5 h-3.5" />}
                    disabled={replayUpTo === null || replayIdx >= maxReplayIdx}
                    onClick={() => {
                      const nextIdx = replayIdx + 1;
                      setReplayUpTo(nextIdx >= maxReplayIdx ? null : (replayPostIds[nextIdx] ?? null));
                    }}
                  >
                    {tr(lang, 'Step Forward', '下一步')}
                  </ActionButton>
                  <ActionButton
                    variant={replayUpTo === null ? 'sky' : 'ghost'}
                    size="xs"
                    onClick={() => setReplayUpTo(null)}
                  >
                    {tr(lang, 'Live', '实时')}
                  </ActionButton>
                </div>

                {activeGraph.latest_post && (
                  <div className="rounded-lg px-2.5 py-2 bg-[var(--bg-solid)] border border-[var(--border-hairline)] flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className="font-mono text-[var(--text-muted)]">{`#${activeGraph.latest_post.post_id}`}</span>
                      <span className="font-mono font-semibold text-[var(--text-primary)]">{`@${activeGraph.latest_post.sender}`}</span>
                      <Badge tone={postKindTone(String(activeGraph.latest_post.kind))} mono>{String(activeGraph.latest_post.kind)}</Badge>
                      <span className="text-[var(--text-secondary)] truncate max-w-[480px]">{activeGraph.latest_post.body}</span>
                    </div>
                  </div>
                )}
              </div>

              {/* SVG Graph + Node Inspector */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
                <div className="lg:col-span-8 space-y-2">
                  <MentionGraphSvg
                    graph={activeGraph}
                    selectedHandle={selectedGraphHandle}
                    onSelectHandle={(h) => setSelectedGraphHandle((cur) => (cur === h ? null : h))}
                    lang={lang}
                  />
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-muted)] px-1">
                    <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-[var(--status-ok)]" />{tr(lang, 'Working', '执行中')}</span>
                    <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-[var(--sky-accent)]" />{tr(lang, 'Waiting (0 tok)', '休眠待命')}</span>
                    <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full bg-[var(--status-warn)]" />{tr(lang, 'Quota Paused', '额度暂停')}</span>
                    <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full border border-dashed border-[var(--text-muted)]" />{tr(lang, 'Retired', '已退役')}</span>
                    <span className="font-mono ml-auto">{tr(lang, 'Click a node to inspect edges', '点击节点查看定向边详情')}</span>
                  </div>
                </div>

                <div className="lg:col-span-4 space-y-2.5">
                  <div className={`${BOX} space-y-2.5`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[var(--text-primary)]">
                        {inspectorNode ? `@${inspectorNode.handle}` : tr(lang, 'Node Inspector', '节点详情')}
                      </span>
                      {inspectorNode && <Badge tone="sky" mono>{`${inspectorNode.role} | ${inspectorNode.provider}`}</Badge>}
                    </div>
                    {inspectorNode ? (
                      <>
                        <KeyValueGrid
                          cols={3}
                          items={[
                            { label: tr(lang, 'State', '状态'), value: formatStateLabel(lang, inspectorNode.state) },
                            { label: tr(lang, 'Sent', '发帖'), value: inspectorNode.posts_sent },
                            { label: tr(lang, 'Compactions', '压缩'), value: inspectorNode.compaction_count },
                          ]}
                        />
                        <div className="space-y-1">
                          <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                            {tr(lang, `Outgoing Mentions (${inspectorOut.length})`, `发出提及 (${inspectorOut.length})`)}
                          </div>
                          {inspectorOut.length === 0 ? (
                            <div className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'None up to this post.', '截至该节点暂无发出。')}</div>
                          ) : (
                            inspectorOut.map((e) => (
                              <div key={`${e.from}->${e.to}`} className="flex items-center justify-between text-[11px] font-mono px-2 py-1 rounded bg-[var(--bg-solid)] border border-[var(--border-hairline)]">
                                <span className="text-[var(--text-primary)]">{`-> @${e.to}`}</span>
                                <span className="text-[var(--text-muted)]">{`x${e.weight} | ${e.kinds.join(', ')}`}</span>
                              </div>
                            ))
                          )}
                        </div>
                        <div className="space-y-1">
                          <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                            {tr(lang, `Incoming Mentions (${inspectorIn.length})`, `收到提及 (${inspectorIn.length})`)}
                          </div>
                          {inspectorIn.length === 0 ? (
                            <div className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'None up to this post.', '截至该节点暂无收到。')}</div>
                          ) : (
                            inspectorIn.map((e) => (
                              <div key={`${e.from}->${e.to}`} className="flex items-center justify-between text-[11px] font-mono px-2 py-1 rounded bg-[var(--bg-solid)] border border-[var(--border-hairline)]">
                                <span className="text-[var(--text-primary)]">{`@${e.from} ->`}</span>
                                <span className="text-[var(--text-muted)]">{`x${e.weight} | ${e.kinds.join(', ')}`}</span>
                              </div>
                            ))
                          )}
                        </div>
                      </>
                    ) : (
                      <div className="text-xs text-[var(--text-muted)]">
                        {tr(lang, 'Select any node in the graph to inspect mention weights.', '点击图谱中任意节点查看交互权重。')}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </Panel>
          )}
        </div>
      )}
    </div>
  );
}

export default SwarmBoardPanel;
