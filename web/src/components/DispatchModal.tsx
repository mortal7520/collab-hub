import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { ShieldAlert, Sparkles, X } from 'lucide-react';
import { apiPost } from '../lib/api';
import { Lang, tr } from '../lib/i18n';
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
  }, [open, workspaces, projectDir]);

  if (!open) return null;

  const runParallelCheck = async () => {
    const files = filesText.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    if (!files.length) {
      toast.info(tr(lang, 'Enter target file paths to check coupling', '请先填写预计涉及的文件路径再做体检'));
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
      toast.error(tr(lang, 'Prompt is required', '请填写任务指令'));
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
      toast.success(tr(lang, 'Task dispatched cleanly', '任务已派发'));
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
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60" onClick={onClose}>
      <div
        role="dialog"
        aria-label={tr(lang, 'Dispatch Background Task', '派发多 Agent 任务')}
        onClick={(e) => e.stopPropagation()}
        className="surface-elevated rounded-xl max-w-lg w-full shadow-2xl overflow-hidden"
      >
        <div className="px-5 py-3.5 hairline-b flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold">{tr(lang, 'Dispatch Task', '派发任务')}</h3>
            <p className="text-xs text-[var(--text-muted)]">{tr(lang, 'Smart routing, coupling preflight & per-batch token cap', '含智能选路、并行耦合体检与单批预算熔断')}</p>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-[var(--text-secondary)]">{tr(lang, 'Agent / Lane', '执行 Agent')}</span>
              <select
                value={member}
                onChange={(e) => setMember(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-[var(--text-primary)]"
              >
                <option value="auto">auto ({tr(lang, 'Smart Route', '智能路由')})</option>
                {members.map((m) => (
                  <option key={m.member} value={m.member}>{m.member} ({m.state})</option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[var(--text-secondary)]">{tr(lang, 'Project', '目标项目')}</span>
              <select
                value={projectDir}
                onChange={(e) => setProjectDir(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-[var(--text-primary)]"
              >
                {workspaces.map((w) => (
                  <option key={w.path} value={w.path}>{w.name}</option>
                ))}
              </select>
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-[var(--text-secondary)]">{tr(lang, 'Title', '任务标题')}</span>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={tr(lang, 'Short outcome summary', '一句话说明交付目标')}
              className="w-full px-2.5 py-1.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-hairline)]"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-[var(--text-secondary)]">{tr(lang, 'Instruction', '任务说明')}</span>
            <textarea
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={tr(lang, 'What files to change, what checks must pass...', '改哪几个模块、需要跑通什么测试...')}
              className="w-full px-2.5 py-1.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono text-[11px]"
            />
          </label>

          <div className="p-2.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--text-secondary)] flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                {tr(lang, 'Parallelism & Cost Guardrail (optional)', '并行耦合预检与批次预算（可选）')}
              </span>
              <button
                type="button"
                onClick={runParallelCheck}
                className="px-2 py-0.5 rounded border border-[var(--border-strong)] hover:bg-[var(--bg-hover)] text-[11px]"
              >
                {tr(lang, 'Check Coupling', '耦合度预检')}
              </button>
            </div>
            <input
              value={filesText}
              onChange={(e) => setFilesText(e.target.value)}
              placeholder={tr(lang, 'Target files comma-separated: src/a.mjs, src/b.mjs', '预计修改文件（逗号分隔，如 src/a.mjs, src/b.mjs）')}
              className="w-full px-2 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] font-mono text-[11px]"
            />
            {fitResult && (
              <div className={`p-2 rounded text-[11px] flex items-start gap-2 ${
                fitResult.recommendation === 'prefer_single_agent'
                  ? 'bg-red-500/10 text-[var(--status-err)]'
                  : 'bg-emerald-500/10 text-[var(--status-ok)]'
              }`}>
                <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{fitResult.reason}</span>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <input
                value={batchId}
                onChange={(e) => setBatchId(e.target.value)}
                placeholder={tr(lang, 'Batch ID (optional)', '批次 ID（可选）')}
                className="px-2 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] font-mono text-[11px]"
              />
              <input
                value={maxTokens}
                onChange={(e) => setMaxTokens(e.target.value)}
                placeholder={tr(lang, 'Batch max tokens (e.g. 300000)', '单批 Token 上限（如 300000）')}
                className="px-2 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-hairline)] font-mono text-[11px]"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-[var(--text-secondary)] cursor-pointer">
            <input type="checkbox" checked={useWorktree} onChange={(e) => setUseWorktree(e.target.checked)} />
            <span>{tr(lang, 'Isolate in a dedicated Git worktree branch', '自动开独立 Git Worktree 分支隔离写入')}</span>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={onClose} className="btn-press px-3 py-1.5 rounded-md border border-[var(--border-hairline)]">
              {tr(lang, 'Cancel', '取消')}
            </button>
            <button
              type="submit"
              disabled={busy}
              className="btn-press px-3.5 py-1.5 rounded-md font-medium bg-[var(--accent-primary)] text-[var(--accent-primary-fg)]"
            >
              {busy ? '...' : tr(lang, 'Dispatch Now', '立即派发')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
