import { lazy, Suspense, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { GitMerge, LayoutList, Play, Plus, RotateCcw, Search, Workflow } from 'lucide-react';
import { toast } from 'sonner';
import { DetailDrawer } from '../components/DetailDrawer';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiGet, apiPost } from '../lib/api';
import { formatRelativeTime, formatStateLabel, Lang, tr } from '../lib/i18n';
import type { TaskRow } from '../lib/types';

const FlowCanvas = lazy(() => import('../viz/FlowCanvas'));

interface TasksViewProps {
  lang: Lang;
  theme: 'dark' | 'light';
  tasks: TaskRow[];
  projectDir: string;
  onOpenTask: (taskId: string) => void;
  onRefresh: () => void;
}

export function TasksView({ lang, theme, tasks, projectDir, onOpenTask, onRefresh }: TasksViewProps) {
  const [subMode, setSubMode] = useState<'list' | 'flow' | 'rooms'>('list');
  const [query, setQuery] = useState('');
  const [stateFilter, setStateFilter] = useState<'all' | 'active' | 'attention' | 'done'>('all');
  const [playbookDrawer, setPlaybookDrawer] = useState(false);
  const [playbook, setPlaybook] = useState('team-sprint');
  const [goal, setGoal] = useState('');
  const [roomNote, setRoomNote] = useState('');
  const [newRoomName, setNewRoomName] = useState('');
  const [newRoomGoal, setNewRoomGoal] = useState('');
  const [creatingRoom, setCreatingRoom] = useState(false);

  const handoffsQuery = useQuery({
    queryKey: ['v4-handoffs'],
    queryFn: () => apiGet<{ handoffs: Array<{ contract_id: string; from_task_id: string; to_task_id?: string; validation_status: string }> }>('/api/v4/handoffs'),
  });
  const recipesQuery = useQuery({
    queryKey: ['recipes'],
    queryFn: () => apiGet<{ recipes: Array<{ recipe_id: string; name: string; description: string }> }>('/api/recipes'),
    enabled: playbookDrawer,
  });
  const roomsQuery = useQuery({
    queryKey: ['rooms'],
    queryFn: () => apiGet<{ rooms: Array<{
      room_id: string;
      name: string;
      goal: string;
      active_claims?: Array<{ claim_id: string; owner_agent: string; path_glob: string; task_scope?: string }>;
      recent_log?: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }>;
    }> }>('/api/rooms'),
    enabled: subMode === 'rooms',
  });
  const roomSummary = roomsQuery.data?.rooms?.[0];
  const roomDetailQuery = useQuery({
    queryKey: ['room-detail', roomSummary?.room_id],
    queryFn: () => apiGet<{ room: {
      room_id: string;
      name: string;
      goal: string;
      active_claims?: Array<{ claim_id: string; owner_agent: string; path_glob: string; task_scope?: string }>;
      logs?: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }>;
    } }>(`/api/rooms?room_id=${encodeURIComponent(roomSummary!.room_id)}`),
    enabled: Boolean(subMode === 'rooms' && roomSummary?.room_id),
  });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      if (stateFilter === 'active' && !['running', 'dispatching', 'dispatched', 'created'].includes(t.state)) return false;
      if (stateFilter === 'attention' && !['needs_input', 'stalled', 'uncertain', 'failed'].includes(t.state)) return false;
      if (stateFilter === 'done' && !['completed', 'cancelled', 'rerouted'].includes(t.state)) return false;
      if (!q) return true;
      return (
        t.task_id.toLowerCase().includes(q)
        || t.member.toLowerCase().includes(q)
        || (t.title || '').toLowerCase().includes(q)
        || (t.branch_name || '').toLowerCase().includes(q)
      );
    });
  }, [tasks, query, stateFilter]);

  const quickRetry = async (e: React.MouseEvent, t: TaskRow) => {
    e.stopPropagation();
    try {
      await apiPost('/api/tasks/dispatch', {
        member: t.member,
        project_dir: t.project_dir,
        title: `${t.title}`,
        prompt: t.prompt,
        async: true,
      });
      toast.success(tr(lang, `Re-dispatched to ${t.member}`, `已重新派给 ${t.member}`));
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const launchPlaybook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!goal.trim()) {
      toast.error(tr(lang, 'Please write a clear goal', '请写明执行目标'));
      return;
    }
    try {
      await apiPost('/api/playbooks/run', { playbook, project_dir: projectDir || undefined, goal: goal.trim() });
      toast.success(tr(lang, 'Workflow started', '多助手协作流水线已启动'));
      setPlaybookDrawer(false);
      setGoal('');
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const room = roomDetailQuery.data?.room || roomSummary;
  const activeClaims = Array.isArray(room?.active_claims) ? room.active_claims : [];
  const roomLogs = Array.isArray((room as { logs?: unknown })?.logs)
    ? ((room as { logs: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }> }).logs)
    : (Array.isArray((room as { recent_log?: unknown })?.recent_log)
      ? ((room as { recent_log: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }> }).recent_log)
      : []);

  const postRoomNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!room || !roomNote.trim()) return;
    try {
      await apiPost('/api/rooms/log', { room_id: room.room_id, actor: 'operator', kind: 'decision', message: roomNote.trim() });
      toast.success(tr(lang, 'Note saved to room', '协作笔记已保存'));
      setRoomNote('');
      roomDetailQuery.refetch();
      roomsQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    const fallbackSlug = (projectDir.split(/[\\/]/).filter(Boolean).pop() || 'shared-room')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 46) || 'shared-room';
    const cleanName = (newRoomName.trim() || fallbackSlug)
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    if (cleanName.length < 2) {
      toast.error(tr(lang, 'Room name needs at least 2 alphanumeric characters', '房间名称至少需要 2 个字母或数字'));
      return;
    }
    setCreatingRoom(true);
    try {
      await apiPost('/api/rooms/create', {
        name: cleanName,
        goal: newRoomGoal.trim() || tr(lang, 'Coordinate shared tasks and file leases', '协调多助手任务与文件占用锁'),
        project_dir: projectDir || undefined,
        confirmed: true,
      });
      toast.success(tr(lang, `Shared room "${cleanName}" created`, `已创建协作室 "${cleanName}"`));
      setNewRoomName('');
      setNewRoomGoal('');
      roomsQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setCreatingRoom(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{tr(lang, 'Tasks & Workflow', '任务与协作流程')}</h1>
          <p className="text-[13px] text-[var(--text-muted)] mt-1">
            {tr(lang, 'Browse runs, inspect the task dependency canvas, or review room leases.', '查看全部任务进度、检查上下游交接关系，或者管理共享房间与文件占用。')}
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <div className="inline-flex items-center p-1 rounded-xl subtle-band text-xs" role="tablist" aria-label={tr(lang, 'Task views', '任务视图')}>
            {([
              { id: 'list', icon: LayoutList, label: tr(lang, 'List', '任务清单') },
              { id: 'flow', icon: Workflow, label: tr(lang, 'Flow', '协作流程图') },
              { id: 'rooms', icon: GitMerge, label: tr(lang, 'Rooms & Locks', '协作室与文件锁') },
            ] as const).map((tab) => {
              const Icon = tab.icon;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={subMode === tab.id}
                  data-tasks-tab={tab.id}
                  onClick={() => setSubMode(tab.id)}
                  className={`btn-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-colors ${
                    subMode === tab.id
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] font-medium shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {subMode === 'list' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl paper-card min-w-[240px] flex-1 max-w-sm">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tr(lang, 'Search by task, agent, or branch...', '搜索任务标题、助手或分支...')}
                className="bg-transparent outline-none text-[13px] w-full"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {([
                { id: 'all', label: tr(lang, 'All', '全部') },
                { id: 'active', label: tr(lang, 'Active', '进行中') },
                { id: 'attention', label: tr(lang, 'Needs Attention', '待处理 / 异常') },
                { id: 'done', label: tr(lang, 'Completed', '已完成') },
              ] as const).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setStateFilter(f.id)}
                  className={`btn-press px-3 py-1.5 rounded-md transition-colors ${
                    stateFilter === f.id
                      ? 'accent-btn font-medium'
                      : 'ghost-btn'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div className="paper-card rounded-2xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[13px] border-collapse">
                <thead>
                  <tr className="hairline-b subtle-band text-xs text-[var(--text-muted)]">
                    <th className="py-3 px-5 font-medium">{tr(lang, 'Task', '任务内容')}</th>
                    <th className="py-3 px-4 font-medium">{tr(lang, 'Assistant', '助手')}</th>
                    <th className="py-3 px-4 font-medium">{tr(lang, 'Status', '状态')}</th>
                    <th className="py-3 px-4 font-medium">{tr(lang, 'Branch & Time', '分支与时间')}</th>
                    <th className="py-3 px-5 font-medium text-right">{tr(lang, 'Action', '操作')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {filtered.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-10 text-center text-[var(--text-muted)]">
                        {tr(lang, 'No matching tasks found.', '暂无匹配的任务')}
                      </td>
                    </tr>
                  ) : filtered.map((t) => (
                    <tr
                      key={t.task_id}
                      tabIndex={0}
                      onClick={() => onOpenTask(t.task_id)}
                      onKeyDown={(e) => e.key === 'Enter' && onOpenTask(t.task_id)}
                      className="cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
                    >
                      <td className="py-3.5 px-5 max-w-[380px]">
                        <div className="font-medium text-[var(--text-primary)] truncate">{t.title || t.task_id}</div>
                      </td>
                      <td className="py-3.5 px-4 text-xs text-[var(--text-secondary)]">{t.member}</td>
                      <td className="py-3.5 px-4">
                        <span className={`inline-block text-xs px-2.5 py-0.5 rounded-md ${
                          t.state === 'completed'
                            ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'
                            : ['failed', 'needs_input', 'stalled', 'uncertain'].includes(t.state)
                              ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]'
                              : 'bg-[var(--status-warn-bg)] text-[var(--status-warn)]'
                        }`}>
                          {formatStateLabel(lang, t.state)}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-xs text-[var(--text-muted)]">
                        <span className="font-mono">{t.branch_name || '-'}</span>
                        <span className="ml-2">{formatRelativeTime(lang, t.updated_at || t.created_at)}</span>
                      </td>
                      <td className="py-3.5 px-5 text-right">
                        <button
                          type="button"
                          onClick={(e) => quickRetry(e, t)}
                          className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-lg ghost-btn text-xs"
                        >
                          <RotateCcw className="w-3 h-3" />
                          {tr(lang, 'Re-run', '重派')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {subMode === 'flow' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[13px] text-[var(--text-secondary)]">
              {tr(lang, 'Click any node to inject mid-flight steering or view logs.', '点击任意节点可打开右侧抽屉补充要求或查看日志；连线显示交接校验状态。')}
            </p>
            <button
              type="button"
              onClick={() => setPlaybookDrawer(true)}
              className="btn-press inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl accent-btn text-xs font-medium"
            >
              <Play className="w-3.5 h-3.5" />
              {tr(lang, 'Run Multi-Agent Workflow', '启动多助手流水线')}
            </button>
          </div>

          <div className="relative">
            <ErrorBoundary lang={lang} fallbackLabel={tr(lang, 'Flow Canvas', '协作流程图')}>
              <Suspense fallback={<PanelSkeleton height="480px" lang={lang} />}>
                <FlowCanvas
                  tasks={tasks}
                  handoffs={handoffsQuery.data?.handoffs || []}
                  theme={theme}
                  lang={lang}
                  onSelectTask={(t) => onOpenTask(t.task_id)}
                />
              </Suspense>
            </ErrorBoundary>
            {tasks.length === 0 && (
              <div className="absolute inset-0 flex items-center justify-center p-6 pointer-events-none">
                <div className="pointer-events-auto rounded-2xl bg-[var(--bg-solid)]/95 border border-[var(--border-hairline)] p-5 max-w-sm text-center space-y-3 shadow-sm">
                  <div className="text-sm font-semibold text-[var(--text-primary)]">
                    {tr(lang, 'No task dependency graph yet', '当前暂无任务依赖图')}
                  </div>
                  <p className="text-xs text-[var(--text-muted)] leading-relaxed">
                    {tr(
                      lang,
                      'Start a multi-agent workflow or dispatch tasks to visualize upstream/downstream handoffs and drag dependency edges.',
                      '启动多助手流水线或派发任务后，即可在此查看上下游交接关系并连线编排依赖。',
                    )}
                  </p>
                  <button
                    type="button"
                    onClick={() => setPlaybookDrawer(true)}
                    className="btn-press inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl accent-btn text-xs font-medium"
                  >
                    <Play className="w-3.5 h-3.5" />
                    {tr(lang, 'Run Multi-Agent Workflow', '启动多助手流水线')}
                  </button>
                </div>
              </div>
            )}
          </div>

          {(handoffsQuery.data?.handoffs || []).length > 0 && (
            <div className="paper-card rounded-2xl p-5 space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-secondary)]">
                <GitMerge className="w-3.5 h-3.5 text-[var(--status-ok)]" />
                {tr(lang, 'Recent Verified Handoffs', '近期上下游交接校验')}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                {(handoffsQuery.data?.handoffs || []).slice(0, 4).map((h) => (
                  <div key={h.contract_id} className="px-3.5 py-2.5 rounded-xl subtle-band flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] truncate">{h.from_task_id} {'->'} {h.to_task_id || 'next'}</span>
                    <span className={h.validation_status === 'valid' ? 'text-[var(--status-ok)] font-medium' : 'text-[var(--status-err)] font-medium'}>
                      {formatStateLabel(lang, h.validation_status)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {subMode === 'rooms' && (
        roomsQuery.isLoading ? (
          <div className="paper-card rounded-2xl p-6 text-xs text-[var(--text-muted)]">
            {tr(lang, 'Loading shared rooms...', '正在加载协作室...')}
          </div>
        ) : !room ? (
          <div className="paper-card rounded-2xl p-6 max-w-xl space-y-4 text-xs">
            <div className="space-y-1">
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                {tr(lang, 'No Shared Room Active Yet', '尚未创建共享协作室')}
              </div>
              <p className="text-[var(--text-muted)] leading-relaxed">
                {tr(
                  lang,
                  'Create a shared collaboration room to coordinate path leases (file locks), staged handoffs, and team decision logs across concurrent agents.',
                  '创建共享协作室后，多助手可在同一项目下申请文件占用锁、暂存交接产物并沉淀共享决策记录。',
                )}
              </p>
            </div>
            <form onSubmit={handleCreateRoom} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label className="block space-y-1">
                  <span className="text-[var(--text-secondary)] font-medium">{tr(lang, 'Room Name', '协作室名称')}</span>
                  <input
                    value={newRoomName}
                    onChange={(e) => setNewRoomName(e.target.value)}
                    placeholder={
                      (projectDir.split(/[\\/]/).filter(Boolean).pop() || 'shared-room')
                        .replace(/[^a-zA-Z0-9._-]+/g, '-')
                        .slice(0, 32)
                    }
                    className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono text-xs text-[var(--text-primary)]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[var(--text-secondary)] font-medium">{tr(lang, 'Goal (optional)', '协作目标（可选）')}</span>
                  <input
                    value={newRoomGoal}
                    onChange={(e) => setNewRoomGoal(e.target.value)}
                    placeholder={tr(lang, 'Coordinate parallel workstreams...', '协调并行开发与文件锁...')}
                    className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-xs text-[var(--text-primary)]"
                  />
                </label>
              </div>
              <button
                type="submit"
                data-action="create-shared-room"
                disabled={creatingRoom}
                className="btn-press inline-flex items-center gap-1.5 px-4 py-2 rounded-xl accent-btn text-xs font-medium disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" />
                {creatingRoom
                  ? tr(lang, 'Creating...', '正在创建...')
                  : tr(lang, 'Create Shared Room', '创建共享协作室')}
              </button>
            </form>
          </div>
        ) : (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          <div className="xl:col-span-5 space-y-4">
            <div className="paper-card rounded-2xl p-5 space-y-3 text-xs">
              <div className="font-semibold text-[var(--text-primary)]">{room.name}</div>
              <p className="text-[var(--text-muted)] leading-relaxed">{room.goal || tr(lang, 'Keep shared decisions and active file locks visible.', '记录团队共识并查看正在锁定的文件。')}</p>

              <form onSubmit={postRoomNote} className="flex gap-2">
                <input
                  value={roomNote}
                  onChange={(e) => setRoomNote(e.target.value)}
                  placeholder={tr(lang, 'Post a decision note...', '补充一条协作说明...')}
                  className="flex-1 px-3 py-1.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)]"
                />
                <button type="submit" disabled={!roomNote.trim()} className="btn-press px-3 py-1.5 rounded-lg accent-btn font-medium disabled:opacity-45">
                  {tr(lang, 'Save', '记录')}
                </button>
              </form>

              {activeClaims.length > 0 && (
                <div className="space-y-1.5 pt-2">
                  <div className="text-[11px] font-medium text-[var(--text-muted)]">{tr(lang, 'Active File Locks', '当前文件占用')}</div>
                  {activeClaims.map((c) => (
                    <div key={c.claim_id} className="p-2.5 rounded-lg subtle-band flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] truncate">{c.path_glob}</span>
                      <span className="text-[var(--text-secondary)] shrink-0">{c.owner_agent}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="xl:col-span-7">
            <div className="paper-card rounded-2xl p-5 space-y-3 text-xs">
              <div className="font-semibold text-[var(--text-primary)]">{tr(lang, 'Room Timeline & Decisions', '房间决策与交接记录')}</div>
              {roomLogs.length === 0 ? (
                <div className="py-8 text-center text-[var(--text-muted)] subtle-band rounded-xl">
                  {tr(lang, 'No room notes posted yet.', '当前暂无房间记录')}
                </div>
              ) : (
                <div className="space-y-1.5 max-h-96 overflow-y-auto">
                  {roomLogs.map((l) => (
                    <div key={l.id} className="p-3 rounded-lg subtle-band">
                      <div className="text-[11px] text-[var(--text-muted)] font-mono">{l.actor} | {l.kind}</div>
                      <div className="text-[var(--text-primary)] mt-0.5">{l.message}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
        )
      )}

      <DetailDrawer
        open={playbookDrawer}
        title={tr(lang, 'Start Multi-Agent Workflow', '启动多助手协作流水线')}
        onClose={() => setPlaybookDrawer(false)}
      >
        <form onSubmit={launchPlaybook} className="space-y-4 text-[13px]">
          <label className="block space-y-1.5">
            <span className="text-[var(--text-secondary)] font-medium">{tr(lang, 'Workflow Pattern', '协作模板')}</span>
            <select
              value={playbook}
              onChange={(e) => setPlaybook(e.target.value)}
              className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)]"
            >
              <option value="team-sprint">{tr(lang, 'Team Sprint (parallel build + review)', '团队冲刺（分工协作 + 交叉审查）')}</option>
              <option value="dual-graph-mission">{tr(lang, 'Architecture Mapping & Safe Change', '架构依赖摸排 + 稳妥改造')}</option>
              <option value="adversarial-debate">{tr(lang, 'Adversarial Critique', '交叉对抗审查')}</option>
              <option value="multi-agent-build">{tr(lang, 'Isolated Worktree Build', '独立分支并行编码')}</option>
              {(recipesQuery.data?.recipes || []).slice(0, 8).map((r) => (
                <option key={r.recipe_id} value={r.recipe_id}>{r.name}</option>
              ))}
            </select>
          </label>
          <label className="block space-y-1.5">
            <span className="text-[var(--text-secondary)] font-medium">{tr(lang, 'Goal & Acceptance', '目标与验收标准')}</span>
            <textarea
              rows={4}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder={tr(lang, 'Describe desired output and tests to pass...', '说明需要做出来的结果以及怎么算通过...')}
              className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)]"
            />
          </label>
          <button type="submit" className="btn-press w-full py-2.5 rounded-xl font-medium accent-btn">
            {tr(lang, 'Start Workflow', '立即启动')}
          </button>
        </form>
      </DetailDrawer>
    </div>
  );
}
