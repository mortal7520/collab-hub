import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertOctagon, CheckCircle2, GitMerge, MessageSquarePlus, Play } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal } from '../components/ConfirmModal';
import { DetailDrawer } from '../components/DetailDrawer';
import { apiGet, apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';

interface WorktreesViewProps {
  lang: Lang;
  overview: Record<string, unknown>;
  onRefresh: () => void;
}

export function WorktreesView({ lang, overview, onRefresh }: WorktreesViewProps) {
  const [selectedWt, setSelectedWt] = useState<string | null>(null);
  const [commentText, setCommentText] = useState('');
  const [mergeTarget, setMergeTarget] = useState<string | null>(null);
  const [queueConfirm, setQueueConfirm] = useState(false);

  const collisionsQuery = useQuery({
    queryKey: ['v4-collisions'],
    queryFn: () => apiGet<{
      worktrees: Array<{ task_id: string; member: string; branch_name: string; isolated_port?: number | null; verify_status?: string | null; touched_files: string[] }>;
      collisions: Array<{ severity: string; kind: string; worktree_a: { branch_name: string; member: string }; worktree_b: { branch_name: string; member: string }; direct_files: string[]; semantic_links: Array<{ file_a: string; file_b: string }> }>;
    }>('/api/v4/worktrees/collisions'),
  });

  const mergeQueue = (Array.isArray(overview.merge_queue) ? overview.merge_queue : []) as Array<{ task_id: string; branch_name: string; status: string; check_summary?: string }>;
  const wtList = collisionsQuery.data?.worktrees || [];
  const collisions = collisionsQuery.data?.collisions || [];

  const postComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedWt || !commentText.trim()) return;
    try {
      await apiPost('/api/worktrees/comments/add', { task_id: selectedWt, file_path: 'src/', line_no: 1, body: commentText.trim() });
      toast.success(tr(lang, 'Inline diff comment attached', 'Diff 批注已记录'));
      setCommentText('');
      setSelectedWt(null);
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const verifyWorktree = async (taskId: string) => {
    try {
      await apiPost('/api/worktrees/verify', { task_id: taskId, preset: 'auto' });
      toast.success(tr(lang, 'Worktree verified cleanly', '工作树测试校验已通过'));
      collisionsQuery.refetch();
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const enqueueWorktree = async (taskId: string) => {
    try {
      await apiPost('/api/merge-queue/enqueue', { task_id: taskId });
      toast.success(tr(lang, 'Enqueued into speculative merge queue', '已加入预演合并队列'));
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
        toast.info(res.error || tr(lang, 'Approval gate created — approve in Review Inbox', '已生成合并审批单，请在收件箱批准'));
      } else {
        toast.success(tr(lang, 'Merged verified worktree', '已完成严格验真合入'));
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
        toast.error(failList[0]?.error || tr(lang, `Merged ${okCount}, blocked ${failList.length}`, `合入 ${okCount} 项，阻断 ${failList.length} 项`));
      } else {
        toast.success(tr(lang, `Verified queue merged (${okCount})`, `安全合并队列已执行（${okCount} 项）`));
      }
      setQueueConfirm(false);
      collisionsQuery.refetch();
      onRefresh();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  return (
    <div className="space-y-4">
      {collisions.length > 0 && (
        <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/35 space-y-2 text-xs">
          <div className="flex items-center gap-2 font-semibold text-[var(--status-err)]">
            <AlertOctagon className="w-4 h-4" />
            {tr(lang, `Cross-Worktree Semantic Collision Detected (${collisions.length})`, `检测到跨分支语义依赖冲突（${collisions.length} 处）`)}
          </div>
          {collisions.map((c, idx) => (
            <div key={idx} className="font-mono text-[11px] text-[var(--text-primary)]">
              {c.worktree_a.branch_name} ({c.worktree_a.member}) {'<->'} {c.worktree_b.branch_name} ({c.worktree_b.member}) | {c.kind}
            </div>
          ))}
        </div>
      )}

      <div className="surface-panel rounded-xl overflow-hidden">
        <div className="px-4 py-3 hairline-b flex items-center justify-between">
          <h2 className="text-xs font-semibold">{tr(lang, 'Active Isolated Git Worktrees & Resource Ports', '隔离工作树分支、独占测试端口与修改文件')}</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="hairline-b bg-[var(--bg-canvas)] text-[11px] text-[var(--text-muted)]">
                <th className="py-2 px-4">Branch</th>
                <th className="py-2 px-3">Agent</th>
                <th className="py-2 px-3">Isolated Port</th>
                <th className="py-2 px-3">Verify</th>
                <th className="py-2 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-hairline)]">
              {wtList.length === 0 ? (
                <tr><td colSpan={5} className="py-6 text-center text-[var(--text-muted)]">{tr(lang, 'No active isolated worktrees.', '暂无活跃工作树')}</td></tr>
              ) : wtList.map((w) => (
                <tr key={w.task_id} className="hover:bg-[var(--bg-hover)]">
                  <td className="py-2.5 px-4 font-mono text-[11px]">{w.branch_name}</td>
                  <td className="py-2.5 px-3 font-mono text-[11px]">{w.member}</td>
                  <td className="py-2.5 px-3 font-mono text-[11px] text-[var(--status-info)]">{w.isolated_port ? `:${w.isolated_port}` : '-'}</td>
                  <td className="py-2.5 px-3 font-mono text-[11px]">{w.verify_status || 'pending'}</td>
                  <td className="py-2.5 px-4 text-right space-x-1.5">
                    <button
                      type="button"
                      onClick={() => verifyWorktree(w.task_id)}
                      className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--border-hairline)] text-[11px] hover:bg-[var(--bg-active)]"
                    >
                      <CheckCircle2 className="w-3 h-3" />{tr(lang, 'Verify', '验真')}
                    </button>
                    <button
                      type="button"
                      onClick={() => enqueueWorktree(w.task_id)}
                      className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--border-hairline)] text-[11px] hover:bg-[var(--bg-active)]"
                    >
                      <GitMerge className="w-3 h-3" />{tr(lang, 'Enqueue', '入队')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedWt(w.task_id)}
                      className="btn-press inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--border-hairline)] text-[11px] hover:bg-[var(--bg-active)]"
                    >
                      <MessageSquarePlus className="w-3 h-3" />{tr(lang, 'Diff Note', '写批注')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="surface-panel rounded-xl p-4 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold flex items-center gap-1.5">
            <GitMerge className="w-3.5 h-3.5 text-[var(--status-ok)]" />
            {tr(lang, 'Speculative Merge Queue', '预演合并队列')}
          </h3>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => apiPost('/api/merge-queue/validate', {}).then(() => toast.success(tr(lang, 'Merge tree validated', '预演冲突检查已完成'))).catch((e) => toast.error(e.message))}
              className="btn-press px-2.5 py-1 rounded border border-[var(--border-hairline)] text-xs hover:bg-[var(--bg-hover)]"
            >
              {tr(lang, 'Validate Merge Tree', '预演冲突检查')}
            </button>
            <button
              type="button"
              disabled={mergeQueue.length === 0}
              onClick={() => setQueueConfirm(true)}
              className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] text-xs font-medium disabled:opacity-45"
            >
              <Play className="w-3 h-3" />{tr(lang, 'Process Verified Queue', '顺序验真合入队列')}
            </button>
          </div>
        </div>
        {mergeQueue.length === 0 ? (
          <div className="text-xs text-[var(--text-muted)] py-3">{tr(lang, 'Merge queue is empty.', '合并队列空闲')}</div>
        ) : (
          <div className="space-y-2 text-xs">
            {mergeQueue.map((mq) => (
              <div key={mq.task_id} className="p-2.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] flex items-center justify-between">
                <div>
                  <div className="font-mono text-[11px]">{mq.branch_name}</div>
                  <div className="text-[11px] text-[var(--text-muted)]">{mq.status} | {mq.check_summary || ''}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setMergeTarget(mq.task_id)}
                  className="btn-press px-2.5 py-1 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] text-xs font-medium"
                >
                  {tr(lang, 'Merge Verified', '验真并合入')}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <DetailDrawer open={Boolean(selectedWt)} title={tr(lang, 'Inline Diff Feedback', '提交 Diff 返工批注')} subtitle={selectedWt || ''} onClose={() => setSelectedWt(null)}>
        <form onSubmit={postComment} className="space-y-3 text-xs">
          <textarea
            rows={4}
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            placeholder={tr(lang, 'Point out exact fix before merge...', '指出需要返工修改的具体细节...')}
            className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]"
          />
          <button type="submit" className="btn-press w-full py-2 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium">
            {tr(lang, 'Save Comment', '提交批注')}
          </button>
        </form>
      </DetailDrawer>

      <ConfirmModal
        open={Boolean(mergeTarget)}
        title={tr(lang, 'Confirm Verified Branch Merge', '确认严格验真合入主干')}
        description={tr(lang, 'Enforces reviewed HEAD SHA and passing tests (require_verified=true) before merging.', '将强制核验已审阅的提交 SHA 与测试通过状态（require_verified=true），校验未通过会安全拦截。')}
        confirmLabel={tr(lang, 'Confirm Merge', '确认合入')}
        cancelLabel={tr(lang, 'Cancel', '取消')}
        danger={false}
        onConfirm={confirmMerge}
        onCancel={() => setMergeTarget(null)}
      />

      <ConfirmModal
        open={queueConfirm}
        title={tr(lang, 'Process Speculative Merge Queue', '执行预演合并队列')}
        description={tr(lang, 'Serially binds reviewed SHAs, requires passing verification checks, and stops immediately on failure.', '按优先级依次核验 HEAD SHA 与测试状态后串行合并，遇到异常立即中止。')}
        confirmLabel={tr(lang, 'Process Queue', '执行队列合入')}
        cancelLabel={tr(lang, 'Cancel', '取消')}
        danger={false}
        onConfirm={confirmQueueProcess}
        onCancel={() => setQueueConfirm(false)}
      />
    </div>
  );
}
