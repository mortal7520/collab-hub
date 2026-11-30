import { lazy, Suspense, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Play, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { DetailDrawer } from '../components/DetailDrawer';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiGet, apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';
import type { TaskRow } from '../lib/types';

const FlowCanvas = lazy(() => import('../viz/FlowCanvas'));

interface DagViewProps {
  lang: Lang;
  theme: 'dark' | 'light';
  tasks: TaskRow[];
  projectDir: string;
  onOpenTask: (taskId: string) => void;
  onRefresh: () => void;
}

export function DagView({ lang, theme, tasks, projectDir, onOpenTask, onRefresh }: DagViewProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [goal, setGoal] = useState('');
  const [playbook, setPlaybook] = useState('team-sprint');

  const handoffsQuery = useQuery({
    queryKey: ['v4-handoffs'],
    queryFn: () => apiGet<{ handoffs: Array<{ contract_id: string; from_task_id: string; to_task_id?: string; validation_status: string }> }>('/api/v4/handoffs'),
  });
  const recipesQuery = useQuery({
    queryKey: ['recipes'],
    queryFn: () => apiGet<{ recipes: Array<{ recipe_id: string; name: string; description: string }> }>('/api/recipes'),
  });

  const launchPlaybook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!goal.trim()) {
      toast.error(tr(lang, 'Goal is required', '请填写流水线目标'));
      return;
    }
    try {
      await apiPost('/api/playbooks/run', { playbook, project_dir: projectDir || undefined, goal: goal.trim() });
      toast.success(tr(lang, `Playbook "${playbook}" launched`, `已启动流水线 ${playbook}`));
      setDrawerOpen(false);
      setGoal('');
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  return (
    <div className="space-y-4">
      <div className="surface-panel rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xs font-semibold">{tr(lang, 'Interactive Multi-Agent Flow Canvas (@xyflow/react)', '可拖拽多 Agent DAG 画布')}</h2>
          <p className="text-[11px] text-[var(--text-muted)]">
            {tr(lang, 'Drag nodes, inspect typed handoff badges on wires, and click any node for steering & logs.', '支持滚轮缩放、拖拽连线；连线上直接标明交接契约是否通过校验，点击节点打开右侧纠偏抽屉。')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          className="btn-press flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-[var(--accent-primary)] text-[var(--accent-primary-fg)]"
        >
          <Play className="w-3.5 h-3.5" />
          {tr(lang, 'Run Playbook / DAG', '运行编排流水线')}
        </button>
      </div>

      <ErrorBoundary fallbackLabel="React Flow DAG">
        <Suspense fallback={<PanelSkeleton height="460px" />}>
          <FlowCanvas
            tasks={tasks}
            handoffs={handoffsQuery.data?.handoffs || []}
            theme={theme}
            onSelectTask={(t) => onOpenTask(t.task_id)}
          />
        </Suspense>
      </ErrorBoundary>

      <div className="surface-panel rounded-xl p-4 space-y-2">
        <div className="flex items-center gap-2 text-xs font-semibold">
          <ShieldAlert className="w-3.5 h-3.5 text-[var(--status-ok)]" />
          {tr(lang, 'Recent Typed Handoff Contracts', '近期结构化交接契约')}
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
          {(handoffsQuery.data?.handoffs || []).slice(0, 4).map((h) => (
            <div key={h.contract_id} className="p-2.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] flex items-center justify-between">
              <span className="font-mono text-[11px] truncate">{h.from_task_id} {'->'} {h.to_task_id || 'next'}</span>
              <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${
                h.validation_status === 'valid' ? 'bg-emerald-500/15 text-[var(--status-ok)]' : 'bg-red-500/15 text-[var(--status-err)]'
              }`}>
                {h.validation_status}
              </span>
            </div>
          ))}
        </div>
      </div>

      <DetailDrawer
        open={drawerOpen}
        title={tr(lang, 'Launch Playbook Workflow', '启动多 Agent 流水线')}
        onClose={() => setDrawerOpen(false)}
      >
        <form onSubmit={launchPlaybook} className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span className="text-[var(--text-secondary)]">{tr(lang, 'Playbook Template', '流水线模板')}</span>
            <select
              value={playbook}
              onChange={(e) => setPlaybook(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]"
            >
              <option value="team-sprint">team-sprint (5-lane squad + review)</option>
              <option value="dual-graph-mission">dual-graph-mission (PageRank + receipts)</option>
              <option value="adversarial-debate">adversarial-debate (cross-family critique)</option>
              <option value="multi-agent-build">multi-agent-build (worktree parallel build)</option>
              {(recipesQuery.data?.recipes || []).slice(0, 8).map((r) => (
                <option key={r.recipe_id} value={r.recipe_id}>{r.name}</option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-[var(--text-secondary)]">{tr(lang, 'Workflow Goal', '执行目标')}</span>
            <textarea
              rows={4}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder={tr(lang, 'Describe clear deliverables and acceptance checks...', '写清楚要交付什么以及如何验收...')}
              className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]"
            />
          </label>
          <button
            type="submit"
            className="btn-press w-full py-2 rounded-md font-medium bg-[var(--accent-primary)] text-[var(--accent-primary-fg)]"
          >
            {tr(lang, 'Start Workflow', '确认启动')}
          </button>
        </form>
      </DetailDrawer>
    </div>
  );
}
