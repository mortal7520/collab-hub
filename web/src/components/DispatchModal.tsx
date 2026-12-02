import { useEffect, useState } from 'react';
import { ChevronDown, ShieldAlert, X } from 'lucide-react';
import { toast } from 'sonner';
import { apiPost } from '../lib/api';
import { formatStateLabel, Lang, tr } from '../lib/i18n';
import type { MemberStatus } from '../lib/types';

interface DispatchModalProps {
  open: boolean;
  onClose: () => void;
  lang: Lang;
  members: MemberStatus[];
  workspaces: Array<{ name: string; path: string }>;
  onDispatched: () => void;
}

export function DispatchModal({ open, onClose, lang, members, workspaces, onDispatched }: DispatchModalProps) {
  const [member, setMember] = useState('auto');
  const [projectDir, setProjectDir] = useState('');
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [filesText, setFilesText] = useState('');
  const [batchId, setBatchId] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [useWorktree, setUseWorktree] = useState(false);
  const [fitResult, setFitResult] = useState<{ recommendation: string; coupling_score: number; reason: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (!projectDir && workspaces[0]?.path) setProjectDir(workspaces[0].path);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, workspaces, projectDir, onClose]);

  if (!open) return null;

  const runParallelCheck = async () => {
    const files = filesText.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    if (!files.length) {
      toast.info(tr(lang, 'Enter file paths first to check coupling', '请先填写打算修改的文件路径'));
      return;
    }
    try {
      const res = await apiPost<{ recommendation: string; coupling_score: number; reason: string }>('/api/v4/parallelism/check', {
        project_dir: projectDir || undefined,
        files,
        agents_count: member === 'auto' ? 2 : 1,
      });
      setFitResult(res);
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) {
      toast.error(tr(lang, 'Please describe what the agent should do', '请先填写任务说明'));
      return;
    }
    setBusy(true);
    try {
      const effectiveBatch = batchId.trim() || undefined;
      if (effectiveBatch && maxTokens.trim()) {
        await apiPost('/api/v4/batch-budgets', {
          batch_id: effectiveBatch,
          project_dir: projectDir || undefined,
          max_tokens: Number(maxTokens),
        });
      }
      await apiPost('/api/tasks/dispatch', {
        member,
        project_dir: projectDir || workspaces[0]?.path,
        title: title.trim() || prompt.trim().slice(0, 48),
        prompt: prompt.trim(),
        batch_id: effectiveBatch,
        worktree: useWorktree,
        async: true,
      });
      toast.success(tr(lang, 'Task dispatched', '任务已派发'));
      setTitle('');
      setPrompt('');
      setFitResult(null);
      onDispatched();
      onClose();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-[2px]" onClick={onClose}>
      <div
        role="dialog"
        aria-label={tr(lang, 'Dispatch New Task', '派发新任务')}
        onClick={(e) => e.stopPropagation()}
        className="paper-card rounded-2xl max-w-lg w-full overflow-hidden"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        <div className="px-6 py-4 hairline-b flex items-center justify-between">
          <div>
            <h3 className="text-[15px] font-semibold">{tr(lang, 'New Task', '派发新任务')}</h3>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">
              {tr(lang, 'Send work to the right AI assistant in one step.', '选好助手与目标仓库即可开始执行。')}
            </p>
          </div>
          <button
            type="button"
            aria-label={tr(lang, 'Close dialog', '关闭弹窗')}
            onClick={onClose}
            className="btn-press p-1.5 rounded-lg hover:bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4 text-[13px]">
          <label className="block space-y-1.5">
            <span className="text-[var(--text-secondary)] font-medium">{tr(lang, 'What should get done?', '要完成什么事情？')}</span>
            <textarea
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={tr(lang, 'Describe the goal, affected files, and checks to run...', '直接写清楚目标、改哪些文件、最后跑什么验证...')}
              className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-[13px] leading-relaxed"
            />
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1.5">
              <span className="text-[var(--text-secondary)] font-medium">{tr(lang, 'Assistant', '负责助手')}</span>
              <select
                aria-label={tr(lang, 'Assistant', '负责助手')}
                value={member}
                onChange={(e) => setMember(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-[var(--text-primary)] text-[13px]"
              >
                <option value="auto">{tr(lang, 'Auto pick best idle', '自动分配最合适的助手')}</option>
                {members.map((m) => (
                  <option key={m.member} value={m.member}>{m.name || m.member} ({formatStateLabel(lang, m.state)})</option>
                ))}
              </select>
            </label>
            <label className="space-y-1.5">
              <span className="text-[var(--text-secondary)] font-medium">{tr(lang, 'Project', '目标项目')}</span>
              {workspaces.length > 0 ? (
                <select
                  aria-label={tr(lang, 'Project', '目标项目')}
                  value={projectDir}
                  onChange={(e) => setProjectDir(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-[var(--text-primary)] text-[13px]"
                >
                  {workspaces.map((w) => (
                    <option key={w.path} value={w.path}>{w.name}</option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  aria-label={tr(lang, 'Project directory path', '目标项目路径')}
                  value={projectDir}
                  onChange={(e) => setProjectDir(e.target.value)}
                  placeholder={tr(lang, 'Workspace path (leave blank for default)', '输入仓库路径（留空使用默认工作区）')}
                  className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-[var(--text-primary)] text-[13px] font-mono"
                />
              )}
            </label>
          </div>

          <label className="flex items-center gap-2.5 text-[var(--text-secondary)] cursor-pointer pt-0.5">
            <input type="checkbox" checked={useWorktree} onChange={(e) => setUseWorktree(e.target.checked)} className="accent-[var(--accent-primary)]" />
            <span>{tr(lang, 'Isolate edits in a dedicated Git branch (recommended for parallel work)', '自动建独立代码分支隔离写入（并行开发推荐）')}</span>
          </label>

          <details className="subtle-band rounded-xl px-4 py-3 group">
            <summary className="cursor-pointer list-none flex items-center justify-between text-xs font-medium text-[var(--text-secondary)]">
              <span>{tr(lang, 'Optional title, budget cap & coupling check', '高级选项：自定义标题、费用封顶与改前冲突体检')}</span>
              <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" />
            </summary>
            <div className="pt-3 space-y-2.5 text-xs">
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={tr(lang, 'Short title (optional)', '短标题（留空会自动截取）')}
                className="w-full px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-hairline)]"
              />
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={batchId}
                  onChange={(e) => setBatchId(e.target.value)}
                  placeholder={tr(lang, 'Batch ID (optional)', '批次编号（可选）')}
                  className="px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-hairline)] font-mono text-[11px]"
                />
                <input
                  value={maxTokens}
                  onChange={(e) => setMaxTokens(e.target.value)}
                  placeholder={tr(lang, 'Max tokens (e.g. 300000)', '本批 Token 上限')}
                  className="px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-hairline)] font-mono text-[11px]"
                />
              </div>
              <div className="flex gap-2">
                <input
                  value={filesText}
                  onChange={(e) => setFilesText(e.target.value)}
                  placeholder={tr(lang, 'Files to touch: src/a.mjs, src/b.mjs', '预计修改文件（逗号分隔）')}
                  className="flex-1 px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-hairline)] font-mono text-[11px]"
                />
                <button
                  type="button"
                  onClick={runParallelCheck}
                  className="btn-press px-3 py-1.5 rounded-lg ghost-btn text-xs shrink-0"
                >
                  {tr(lang, 'Check Fit', '体检')}
                </button>
              </div>
              {fitResult && (
                <div className={`p-2.5 rounded-lg text-xs flex items-start gap-2 ${
                  fitResult.recommendation === 'prefer_single_agent'
                    ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]'
                    : fitResult.recommendation === 'caution_shared_core'
                      ? 'bg-[var(--status-warn-bg)] text-[var(--status-warn)]'
                      : 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]'
                }`}>
                  <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <div className="font-mono font-semibold text-[11px]">
                      {fitResult.recommendation === 'prefer_single_agent'
                        ? tr(lang, 'Recommend Single Agent', '建议单助手串行')
                        : fitResult.recommendation === 'caution_shared_core'
                          ? tr(lang, 'Caution: Shared Core', '注意共享核心依赖')
                          : tr(lang, 'Parallel Safe', '适合并行分支')}
                      {typeof fitResult.coupling_score === 'number' ? ` (${fitResult.coupling_score}/100)` : ''}
                    </div>
                    <div>
                      {fitResult.reason || tr(lang, 'Coupling check completed.', '文件耦合体检完成。')}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </details>

          <div className="flex justify-end gap-2.5 pt-2">
            <button type="button" onClick={onClose} className="btn-press px-4 py-2 rounded-lg ghost-btn text-[13px]">
              {tr(lang, 'Cancel', '取消')}
            </button>
            <button
              type="submit"
              disabled={busy}
              className="btn-press px-4 py-2 rounded-lg font-medium accent-btn text-[13px]"
            >
              {busy ? '...' : tr(lang, 'Start Task', '立即派发')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
