import { lazy, useMemo, useState } from 'react';
import { GitMerge, LayoutList, Play, Plus, RotateCcw, Search, Workflow } from 'lucide-react';
import { toast } from 'sonner';
import { DetailDrawer } from '../components/DetailDrawer';
import { LazyPane } from '../components/ErrorBoundary';
import { ActionButton, Badge, DataTable, EmptyState, Field, FilterBar, INPUT_CLS, Panel, statusTone, TabBar } from '../components/ui';
import { apiPost } from '../lib/api';
import { preventAnd, stopAnd, useApiAction, usePollingResource } from '../lib/hooks';
import { formatRelativeTime, formatStateLabel, type Lang, tr } from '../lib/i18n';
import type { TaskRow } from '../lib/types';

const FlowCanvas = lazy(() => import('../viz/FlowCanvas'));

interface RoomShape {
  room_id: string;
  name: string;
  goal: string;
  active_claims?: Array<{ claim_id: string; owner_agent: string; path_glob: string; task_scope?: string }>;
  logs?: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }>;
  recent_log?: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }>;
}

export function TasksView({ lang, theme, tasks, projectDir, onOpenTask, onRefresh }: { lang: Lang; theme: 'dark' | 'light'; tasks: TaskRow[]; projectDir: string; onOpenTask: (taskId: string) => void; onRefresh: () => void }) {
  const { busyKey, run } = useApiAction();
  const [subMode, setSubMode] = useState<'list' | 'flow' | 'rooms'>('list');
  const [query, setQuery] = useState('');
  const [stateFilter, setStateFilter] = useState<'all' | 'active' | 'attention' | 'done'>('all');
  const [playbookDrawer, setPlaybookDrawer] = useState(false);
  const [playbook, setPlaybook] = useState('team-sprint');
  const [goal, setGoal] = useState('');
  const [roomNote, setRoomNote] = useState('');
  const [newRoom, setNewRoom] = useState({ name: '', goal: '' });

  const handoffsQ = usePollingResource<{ handoffs: Array<{ contract_id: string; from_task_id: string; to_task_id?: string; validation_status: string }> }>(['v4-handoffs'], '/api/v4/handoffs');
  const recipesQ = usePollingResource<{ recipes: Array<{ recipe_id: string; name: string }> }>(['recipes'], '/api/recipes', { enabled: playbookDrawer });
  const roomsQ = usePollingResource<{ rooms: RoomShape[] }>(['rooms'], '/api/rooms', { enabled: subMode === 'rooms' });
  const roomSummary = roomsQ.data?.rooms?.[0];
  const roomDetailQ = usePollingResource<{ room: RoomShape }>(['room-detail', roomSummary?.room_id], `/api/rooms?room_id=${encodeURIComponent(roomSummary?.room_id || '')}`, { enabled: Boolean(subMode === 'rooms' && roomSummary?.room_id) });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      if (stateFilter === 'active' && !['running', 'dispatching', 'dispatched', 'created'].includes(t.state)) return false;
      if (stateFilter === 'attention' && !['needs_input', 'stalled', 'uncertain', 'failed'].includes(t.state)) return false;
      if (stateFilter === 'done' && !['completed', 'cancelled', 'rerouted'].includes(t.state)) return false;
      return !q || `${t.task_id} ${t.member} ${t.title || ''} ${t.branch_name || ''}`.toLowerCase().includes(q);
    });
  }, [tasks, query, stateFilter]);

  const room = roomDetailQ.data?.room || roomSummary;
  const activeClaims = Array.isArray(room?.active_claims) ? room.active_claims : [];
  const roomLogs = Array.isArray(room?.logs) ? room.logs : Array.isArray(room?.recent_log) ? room.recent_log : [];

  const launchPlaybook = (e: React.FormEvent) => {
    e.preventDefault();
    if (!goal.trim()) {
      toast.error(tr(lang, 'Please write a clear goal', '请写明执行目标'));
      return;
    }
    void run(() => apiPost('/api/playbooks/run', { playbook, project_dir: projectDir || undefined, goal: goal.trim() }), {
      key: 'playbook',
      success: tr(lang, 'Workflow started', '多助手协作流水线已启动'),
      onSuccess: () => {
        setPlaybookDrawer(false);
        setGoal('');
        onRefresh();
      },
    });
  };

  const handleCreateRoom = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    const cleanName = clean(newRoom.name.trim() || clean(projectDir.split(/[\\/]/).filter(Boolean).pop() || 'shared-room').slice(0, 46) || 'shared-room').slice(0, 48);
    if (cleanName.length < 2) {
      toast.error(tr(lang, 'Room name needs at least 2 alphanumeric characters', '房间名称至少需要 2 个字母或数字'));
      return;
    }
    void run(() => apiPost('/api/rooms/create', { name: cleanName, goal: newRoom.goal.trim() || tr(lang, 'Coordinate shared tasks and file leases', '协调多助手任务与文件占用锁'), project_dir: projectDir || undefined, confirmed: true }), {
      key: 'create-room',
      success: tr(lang, `Shared room "${cleanName}" created`, `已创建协作室 "${cleanName}"`),
      onSuccess: () => {
        setNewRoom({ name: '', goal: '' });
        roomsQ.refetch();
      },
    });
  };

  const tabs = [
    { id: 'list' as const, icon: LayoutList, label: tr(lang, 'List', '任务清单') },
    { id: 'flow' as const, icon: Workflow, label: tr(lang, 'Flow', '协作流程图') },
    { id: 'rooms' as const, icon: GitMerge, label: tr(lang, 'Rooms & Locks', '协作室与文件锁') },
  ];
  const runWorkflowBtn = (
    <ActionButton variant="accent" size="md" icon={<Play className="w-3.5 h-3.5" />} onClick={() => setPlaybookDrawer(true)}>
      {tr(lang, 'Run Multi-Agent Workflow', '启动多助手流水线')}
    </ActionButton>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{tr(lang, 'Tasks & Workflow', '任务与协作流程')}</h1>
          <p className="text-[13px] text-[var(--text-muted)] mt-1">{tr(lang, 'Browse runs, inspect the task dependency canvas, or review room leases.', '查看全部任务进度、检查上下游交接关系，或者管理共享房间与文件占用。')}</p>
        </div>
        <TabBar items={tabs} value={subMode} onChange={setSubMode} ariaLabel={tr(lang, 'Task views', '任务视图')} variant="segment" dataAttr="data-tasks-tab" />
      </div>

      {subMode === 'list' && (
        <div className="space-y-4">
          <FilterBar
            query={query}
            onQueryChange={setQuery}
            placeholder={tr(lang, 'Search by task, agent, or branch...', '搜索任务标题、助手或分支...')}
            searchIcon={<Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />}
            activeFilter={stateFilter}
            onFilterChange={setStateFilter}
            filters={[{ id: 'all', label: tr(lang, 'All', '全部') }, { id: 'active', label: tr(lang, 'Active', '进行中') }, { id: 'attention', label: tr(lang, 'Needs Attention', '待处理 / 异常') }, { id: 'done', label: tr(lang, 'Completed', '已完成') }]}
          />
          <Panel padded={false}>
            <DataTable
              headers={[{ label: tr(lang, 'Task', '任务内容'), className: 'px-5' }, { label: tr(lang, 'Assistant', '助手'), className: 'px-4' }, { label: tr(lang, 'Status', '状态'), className: 'px-4' }, { label: tr(lang, 'Branch & Time', '分支与时间'), className: 'px-4' }, { label: tr(lang, 'Action', '操作'), className: 'px-5 text-right' }]}
              isEmpty={filtered.length === 0}
              empty={tr(lang, 'No matching tasks found.', '暂无匹配的任务')}
            >
              {filtered.map((t) => (
                <tr key={t.task_id} tabIndex={0} onClick={() => onOpenTask(t.task_id)} onKeyDown={(e) => e.key === 'Enter' && onOpenTask(t.task_id)} className="cursor-pointer hover:bg-[var(--bg-hover)] transition-colors">
                  <td className="py-3.5 px-5 max-w-[380px]"><div className="font-medium text-[var(--text-primary)] truncate">{t.title || t.task_id}</div></td>
                  <td className="py-3.5 px-4 text-xs text-[var(--text-secondary)]">{t.member}</td>
                  <td className="py-3.5 px-4"><Badge tone={statusTone(t.state)}>{formatStateLabel(lang, t.state)}</Badge></td>
                  <td className="py-3.5 px-4 text-xs text-[var(--text-muted)]"><span className="font-mono">{t.branch_name || '-'}</span><span className="ml-2">{formatRelativeTime(lang, t.updated_at || t.created_at)}</span></td>
                  <td className="py-3.5 px-5 text-right">
                    <ActionButton variant="ghost" size="sm" icon={<RotateCcw className="w-3 h-3" />} onClick={stopAnd(() => void run(() => apiPost('/api/tasks/dispatch', { member: t.member, project_dir: t.project_dir, title: t.title, prompt: t.prompt, async: true }), { key: `retry:${t.task_id}`, success: tr(lang, `Re-dispatched to ${t.member}`, `已重新派给 ${t.member}`), onSuccess: onRefresh }))}>
                      {tr(lang, 'Re-run', '重派')}
                    </ActionButton>
                  </td>
                </tr>
              ))}
            </DataTable>
          </Panel>
        </div>
      )}

      {subMode === 'flow' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[13px] text-[var(--text-secondary)]">{tr(lang, 'Click any node to inject mid-flight steering or view logs.', '点击任意节点可打开右侧抽屉补充要求或查看日志；连线显示交接校验状态。')}</p>
            {runWorkflowBtn}
          </div>
          <div className="relative">
            <LazyPane lang={lang} label={tr(lang, 'Flow Canvas', '协作流程图')} height="480px">
              <FlowCanvas tasks={tasks} handoffs={handoffsQ.data?.handoffs || []} theme={theme} lang={lang} onSelectTask={(t) => onOpenTask(t.task_id)} />
            </LazyPane>
            {tasks.length === 0 && (
              <div className="absolute inset-0 flex items-center justify-center p-6 pointer-events-none">
                <div className="pointer-events-auto rounded-2xl bg-[var(--bg-solid)]/95 border border-[var(--border-hairline)] p-5 max-w-sm text-center space-y-3 shadow-sm">
                  <div className="text-sm font-semibold text-[var(--text-primary)]">{tr(lang, 'No task dependency graph yet', '当前暂无任务依赖图')}</div>
                  <p className="text-xs text-[var(--text-muted)] leading-relaxed">{tr(lang, 'Start a multi-agent workflow or dispatch tasks to visualize upstream/downstream handoffs and drag dependency edges.', '启动多助手流水线或派发任务后，即可在此查看上下游交接关系并连线编排依赖。')}</p>
                  {runWorkflowBtn}
                </div>
              </div>
            )}
          </div>
          {(handoffsQ.data?.handoffs || []).length > 0 && (
            <Panel icon={<GitMerge className="w-3.5 h-3.5 text-[var(--status-ok)]" />} title={tr(lang, 'Recent Verified Handoffs', '近期上下游交接校验')}>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                {(handoffsQ.data?.handoffs || []).slice(0, 4).map((h) => (
                  <div key={h.contract_id} className="px-3.5 py-2.5 rounded-xl subtle-band flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] truncate">{h.from_task_id} {'->'} {h.to_task_id || 'next'}</span>
                    <span className={h.validation_status === 'valid' ? 'text-[var(--status-ok)] font-medium' : 'text-[var(--status-err)] font-medium'}>{formatStateLabel(lang, h.validation_status)}</span>
                  </div>
                ))}
              </div>
            </Panel>
          )}
        </div>
      )}

      {subMode === 'rooms' && (
        roomsQ.isLoading ? (
          <Panel className="text-xs text-[var(--text-muted)]">{tr(lang, 'Loading shared rooms...', '正在加载协作室...')}</Panel>
        ) : !room ? (
          <Panel className="max-w-xl text-xs" title={tr(lang, 'No Shared Room Active Yet', '尚未创建共享协作室')} subtitle={tr(lang, 'Create a shared collaboration room to coordinate path leases (file locks), staged handoffs, and team decision logs across concurrent agents.', '创建共享协作室后，多助手可在同一项目下申请文件占用锁、暂存交接产物并沉淀共享决策记录。')}>
            <form onSubmit={handleCreateRoom} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <Field label={tr(lang, 'Room Name', '协作室名称')}>
                  <input value={newRoom.name} onChange={(e) => setNewRoom((p) => ({ ...p, name: e.target.value }))} placeholder={(projectDir.split(/[\\/]/).filter(Boolean).pop() || 'shared-room').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 32)} className={`${INPUT_CLS} font-mono text-xs`} />
                </Field>
                <Field label={tr(lang, 'Goal (optional)', '协作目标（可选）')}>
                  <input value={newRoom.goal} onChange={(e) => setNewRoom((p) => ({ ...p, goal: e.target.value }))} placeholder={tr(lang, 'Coordinate parallel workstreams...', '协调并行开发与文件锁...')} className={`${INPUT_CLS} text-xs`} />
                </Field>
              </div>
              <ActionButton type="submit" variant="accent" size="md" data-action="create-shared-room" busy={busyKey === 'create-room'} icon={<Plus className="w-3.5 h-3.5" />}>
                {busyKey === 'create-room' ? tr(lang, 'Creating...', '正在创建...') : tr(lang, 'Create Shared Room', '创建共享协作室')}
              </ActionButton>
            </form>
          </Panel>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 text-xs">
            <Panel className="xl:col-span-5" title={room.name} subtitle={room.goal || tr(lang, 'Keep shared decisions and active file locks visible.', '记录团队共识并查看正在锁定的文件。')}>
              <form
                onSubmit={preventAnd(() =>
                  roomNote.trim() && void run(() => apiPost('/api/rooms/log', { room_id: room.room_id, actor: 'operator', kind: 'decision', message: roomNote.trim() }), {
                    key: 'room-log',
                    success: tr(lang, 'Note saved to room', '协作笔记已保存'),
                    onSuccess: () => {
                      setRoomNote('');
                      roomDetailQ.refetch();
                      roomsQ.refetch();
                    },
                  }),
                )}
                className="flex gap-2"
              >
                <input value={roomNote} onChange={(e) => setRoomNote(e.target.value)} placeholder={tr(lang, 'Post a decision note...', '补充一条协作说明...')} className="flex-1 px-3 py-1.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)]" />
                <ActionButton type="submit" variant="accent" size="sm" disabled={!roomNote.trim()}>{tr(lang, 'Save', '记录')}</ActionButton>
              </form>
              {activeClaims.length > 0 && (
                <div className="space-y-1.5 pt-2">
                  <div className="text-[11px] font-medium text-[var(--text-muted)]">{tr(lang, 'Active File Locks', '当前文件占用')}</div>
                  {activeClaims.map((c) => (
                    <div key={c.claim_id} className="p-2.5 rounded-lg subtle-band flex items-center justify-between gap-2"><span className="font-mono text-[11px] truncate">{c.path_glob}</span><span className="text-[var(--text-secondary)] shrink-0">{c.owner_agent}</span></div>
                  ))}
                </div>
              )}
            </Panel>
            <Panel className="xl:col-span-7" title={tr(lang, 'Room Timeline & Decisions', '房间决策与交接记录')}>
              {roomLogs.length === 0 ? (
                <EmptyState compact description={tr(lang, 'No room notes posted yet.', '当前暂无房间记录')} />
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
            </Panel>
          </div>
        )
      )}

      <DetailDrawer open={playbookDrawer} title={tr(lang, 'Start Multi-Agent Workflow', '启动多助手协作流水线')} onClose={() => setPlaybookDrawer(false)}>
        <form onSubmit={launchPlaybook} className="space-y-4 text-[13px]">
          <Field label={tr(lang, 'Workflow Pattern', '协作模板')}>
            <select value={playbook} onChange={(e) => setPlaybook(e.target.value)} className={INPUT_CLS}>
              <option value="team-sprint">{tr(lang, 'Team Sprint (parallel build + review)', '团队冲刺（分工协作 + 交叉审查）')}</option>
              <option value="dual-graph-mission">{tr(lang, 'Architecture Mapping & Safe Change', '架构依赖摸排 + 稳妥改造')}</option>
              <option value="adversarial-debate">{tr(lang, 'Adversarial Critique', '交叉对抗审查')}</option>
              <option value="multi-agent-build">{tr(lang, 'Isolated Worktree Build', '独立分支并行编码')}</option>
              {(recipesQ.data?.recipes || []).slice(0, 8).map((r) => <option key={r.recipe_id} value={r.recipe_id}>{r.name}</option>)}
            </select>
          </Field>
          <Field label={tr(lang, 'Goal & Acceptance', '目标与验收标准')}>
            <textarea rows={4} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder={tr(lang, 'Describe desired output and tests to pass...', '说明需要做出来的结果以及怎么算通过...')} className={INPUT_CLS} />
          </Field>
          <ActionButton type="submit" variant="accent" size="md" className="w-full py-2.5">{tr(lang, 'Start Workflow', '立即启动')}</ActionButton>
        </form>
      </DetailDrawer>
    </div>
  );
}
