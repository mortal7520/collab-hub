import { useEffect, useState } from 'react';
import { ChevronDown, ShieldAlert, X } from 'lucide-react';
import { toast } from 'sonner';
import { ActionButton, Field, INPUT_CLS, ModalShell } from './ui';
import { apiPost } from '../lib/api';
import { useApiAction } from '../lib/hooks';
import { formatStateLabel, type Lang, tr } from '../lib/i18n';
import type { MemberStatus } from '../lib/types';

const SUB_INPUT = 'w-full px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-hairline)]';

export function DispatchModal({ open, onClose, lang, members, workspaces, onDispatched }: {
  open: boolean;
  onClose: () => void;
  lang: Lang;
  members: MemberStatus[];
  workspaces: Array<{ name: string; path: string }>;
  onDispatched: () => void;
}) {
  const [f, setF] = useState({ member: 'auto', projectDir: '', title: '', prompt: '', files: '', batchId: '', maxTokens: '', worktree: false });
  const [fitResult, setFitResult] = useState<{ recommendation: string; coupling_score: number; reason: string } | null>(null);
  const { busy, run } = useApiAction();
  const patch = (next: Partial<typeof f>) => setF((p) => ({ ...p, ...next }));

  useEffect(() => {
    if (open && !f.projectDir && workspaces[0]?.path) patch({ projectDir: workspaces[0].path });
  }, [open, workspaces, f.projectDir]);

  const runParallelCheck = () => {
    const files = f.files.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    if (!files.length) {
      toast.info(tr(lang, 'Enter file paths first to check coupling', '请先填写打算修改的文件路径'));
      return;
    }
    void run(() => apiPost<{ recommendation: string; coupling_score: number; reason: string }>('/api/v4/parallelism/check', { project_dir: f.projectDir || undefined, files, agents_count: f.member === 'auto' ? 2 : 1 }), { key: 'fit', onSuccess: setFitResult });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!f.prompt.trim()) {
      toast.error(tr(lang, 'Please describe what the agent should do', '请先填写任务说明'));
      return;
    }
    void run(async () => {
      const batch = f.batchId.trim() || undefined;
      if (batch && f.maxTokens.trim()) await apiPost('/api/v4/batch-budgets', { batch_id: batch, project_dir: f.projectDir || undefined, max_tokens: Number(f.maxTokens) });
      return apiPost('/api/tasks/dispatch', { member: f.member, project_dir: f.projectDir || workspaces[0]?.path, title: f.title.trim() || f.prompt.trim().slice(0, 48), prompt: f.prompt.trim(), batch_id: batch, worktree: f.worktree, async: true });
    }, {
      key: 'submit',
      success: tr(lang, 'Task dispatched', '任务已派发'),
      onSuccess: () => {
        patch({ title: '', prompt: '' });
        setFitResult(null);
        onDispatched();
        onClose();
      },
    });
  };

  return (
    <ModalShell open={open} onClose={onClose} ariaLabel={tr(lang, 'Dispatch New Task', '派发新任务')} busy={busy}>
      <div className="px-6 py-4 hairline-b flex items-center justify-between">
        <div>
          <h3 className="text-[15px] font-semibold">{tr(lang, 'New Task', '派发新任务')}</h3>
          <p className="text-xs text-[var(--text-muted)] mt-0.5">{tr(lang, 'Send work to the right AI assistant in one step.', '选好助手与目标仓库即可开始执行。')}</p>
        </div>
        <button type="button" aria-label={tr(lang, 'Close dialog', '关闭弹窗')} onClick={onClose} className="btn-press p-1.5 rounded-lg hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)]"><X className="w-4 h-4" /></button>
      </div>

      <form onSubmit={handleSubmit} className="p-6 space-y-4 text-[13px]">
        <Field label={tr(lang, 'What should get done?', '要完成什么事情？')}>
          <textarea rows={3} value={f.prompt} onChange={(e) => patch({ prompt: e.target.value })} placeholder={tr(lang, 'Describe the goal, affected files, and checks to run...', '直接写清楚目标、改哪些文件、最后跑什么验证...')} className={`${INPUT_CLS} text-[13px] leading-relaxed`} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label={tr(lang, 'Assistant', '负责助手')}>
            <select aria-label={tr(lang, 'Assistant', '负责助手')} value={f.member} onChange={(e) => patch({ member: e.target.value })} className={`${INPUT_CLS} text-[13px]`}>
              <option value="auto">{tr(lang, 'Auto pick best idle', '自动分配最合适的助手')}</option>
              {members.map((m) => <option key={m.member} value={m.member}>{m.name || m.member} ({formatStateLabel(lang, m.state)})</option>)}
            </select>
          </Field>
          <Field label={tr(lang, 'Project', '目标项目')}>
            {workspaces.length > 0 ? (
              <select aria-label={tr(lang, 'Project', '目标项目')} value={f.projectDir} onChange={(e) => patch({ projectDir: e.target.value })} className={`${INPUT_CLS} text-[13px]`}>
                {workspaces.map((w) => <option key={w.path} value={w.path}>{w.name}</option>)}
              </select>
            ) : (
              <input type="text" aria-label={tr(lang, 'Project directory path', '目标项目路径')} value={f.projectDir} onChange={(e) => patch({ projectDir: e.target.value })} placeholder={tr(lang, 'Workspace path (leave blank for default)', '输入仓库路径（留空使用默认工作区）')} className={`${INPUT_CLS} text-[13px] font-mono`} />
            )}
          </Field>
        </div>

        <label className="flex items-center gap-2.5 text-[var(--text-secondary)] cursor-pointer pt-0.5">
          <input type="checkbox" checked={f.worktree} onChange={(e) => patch({ worktree: e.target.checked })} className="accent-[var(--accent-primary)]" />
          <span>{tr(lang, 'Isolate edits in a dedicated Git branch (recommended for parallel work)', '自动建独立代码分支隔离写入（并行开发推荐）')}</span>
        </label>

        <details className="subtle-band rounded-xl px-4 py-3 group">
          <summary className="cursor-pointer list-none flex items-center justify-between text-xs font-medium text-[var(--text-secondary)]">
            <span>{tr(lang, 'Optional title, budget cap & coupling check', '高级选项：自定义标题、费用封顶与改前冲突体检')}</span>
            <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" />
          </summary>
          <div className="pt-3 space-y-2.5 text-xs">
            <input value={f.title} onChange={(e) => patch({ title: e.target.value })} placeholder={tr(lang, 'Short title (optional)', '短标题（留空会自动截取）')} className={SUB_INPUT} />
            <div className="grid grid-cols-2 gap-2">
              <input value={f.batchId} onChange={(e) => patch({ batchId: e.target.value })} placeholder={tr(lang, 'Batch ID (optional)', '批次编号（可选）')} className={`${SUB_INPUT} font-mono text-[11px]`} />
              <input value={f.maxTokens} onChange={(e) => patch({ maxTokens: e.target.value })} placeholder={tr(lang, 'Max tokens (e.g. 300000)', '本批 Token 上限')} className={`${SUB_INPUT} font-mono text-[11px]`} />
            </div>
            <div className="flex gap-2">
              <input value={f.files} onChange={(e) => patch({ files: e.target.value })} placeholder={tr(lang, 'Files to touch: src/a.mjs, src/b.mjs', '预计修改文件（逗号分隔）')} className={`${SUB_INPUT} flex-1 font-mono text-[11px]`} />
              <ActionButton variant="ghost" size="sm" onClick={runParallelCheck} className="shrink-0">{tr(lang, 'Check Fit', '体检')}</ActionButton>
            </div>
            {fitResult && (
              <div className={`p-2.5 rounded-lg text-xs flex items-start gap-2 ${fitResult.recommendation === 'prefer_single_agent' ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]' : fitResult.recommendation === 'caution_shared_core' ? 'bg-[var(--status-warn-bg)] text-[var(--status-warn)]' : 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'}`}>
                <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-mono font-semibold text-[11px]">
                    {fitResult.recommendation === 'prefer_single_agent' ? tr(lang, 'Recommend Single Agent', '建议单助手串行') : fitResult.recommendation === 'caution_shared_core' ? tr(lang, 'Caution: Shared Core', '注意共享核心依赖') : tr(lang, 'Parallel Safe', '适合并行分支')}
                    {typeof fitResult.coupling_score === 'number' ? ` (${fitResult.coupling_score}/100)` : ''}
                  </div>
                  <div>{fitResult.reason || tr(lang, 'Coupling check completed.', '文件耦合体检完成。')}</div>
                </div>
              </div>
            )}
          </div>
        </details>

        <div className="flex justify-end gap-2.5 pt-2">
          <ActionButton variant="ghost" size="md" onClick={onClose}>{tr(lang, 'Cancel', '取消')}</ActionButton>
          <ActionButton type="submit" variant="accent" size="md" busy={busy}>{busy ? '...' : tr(lang, 'Start Task', '立即派发')}</ActionButton>
        </div>
      </form>
    </ModalShell>
  );
}
