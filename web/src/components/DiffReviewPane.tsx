import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { MultiFileDiff, type DiffLineAnnotation } from '@pierre/diffs/react';
import { AlertTriangle, CheckCircle2, Columns2, FileCode2, GitBranch, GitMerge, MessageSquarePlus, RotateCcw, Rows3, ShieldCheck, TerminalSquare } from 'lucide-react';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import { ConfirmModal } from './ConfirmModal';
import { ActionButton, Badge, statusTone } from './ui';
import { apiPost } from '../lib/api';
import { useApiAction, usePollingResource } from '../lib/hooks';
import { formatStateLabel, type Lang, tr } from '../lib/i18n';
import type { WorktreeCommentRow, WorktreeDiffManifest, WorktreeFileDiffPayload } from '../lib/types';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';

export interface DiffWorktreeOption {
  task_id: string;
  branch_name: string;
  member: string;
  verify_status?: string | null;
}

export function DiffReviewPane({ taskId, lang, theme, worktrees, onSelectWorktree, onOpenTopology, onRefresh }: {
  taskId: string | null;
  lang: Lang;
  theme: 'dark' | 'light';
  worktrees: DiffWorktreeOption[];
  onSelectWorktree?: (taskId: string) => void;
  onOpenTopology?: () => void;
  onRefresh: () => void;
}) {
  const qc = useQueryClient();
  const { busy, busyKey, run } = useApiAction();
  const [mergeConfirmOpen, setMergeConfirmOpen] = useState(false);
  const [commentBody, setCommentBody] = useState('');
  const [reworkNote, setReworkNote] = useState('');
  const [composer, setComposer] = useState<{ open: boolean; line: number; side: 'new' | 'old' }>({ open: false, line: 1, side: 'new' });

  const { selectedFileByTask, setSelectedFile, draftCommentAnchor, setDraftCommentAnchor, diffStyle, setDiffStyle } = useWorkbenchStore(
    useShallow((s) => ({ selectedFileByTask: s.selectedFileByTask, setSelectedFile: s.setSelectedFile, draftCommentAnchor: s.draftCommentAnchor, setDraftCommentAnchor: s.setDraftCommentAnchor, diffStyle: s.diffStyle, setDiffStyle: s.setDiffStyle })),
  );

  const activeTaskId = useMemo(
    () => (worktrees.length === 0 ? null : taskId && worktrees.some((w) => w.task_id === taskId) ? taskId : worktrees[0]?.task_id || null),
    [taskId, worktrees],
  );

  const manifestQ = usePollingResource<WorktreeDiffManifest>(['v5-worktree-diff', activeTaskId], `/api/v5/worktrees/diff?task_id=${encodeURIComponent(activeTaskId || '')}`, { enabled: Boolean(activeTaskId), retry: false });
  const manifest = manifestQ.data;
  const files = manifest?.files || [];
  const storedPath = activeTaskId ? selectedFileByTask[activeTaskId] : undefined;
  const selectedFile = useMemo(() => files.find((f) => f.path === storedPath) || files[0] || null, [files, storedPath]);

  useEffect(() => {
    if (activeTaskId && selectedFile && storedPath !== selectedFile.path) setSelectedFile(activeTaskId, selectedFile.path);
  }, [activeTaskId, selectedFile, storedPath, setSelectedFile]);

  useEffect(() => {
    if (draftCommentAnchor && draftCommentAnchor.taskId === activeTaskId && draftCommentAnchor.filePath === selectedFile?.path) {
      setComposer({ open: true, line: draftCommentAnchor.lineNo, side: draftCommentAnchor.side });
    }
  }, [draftCommentAnchor, activeTaskId, selectedFile?.path]);

  const fileDiffUrl = useMemo(() => {
    const qs = new URLSearchParams({ task_id: activeTaskId || '', path: selectedFile?.path || '' });
    if (selectedFile?.prev_path) qs.set('prev_path', selectedFile.prev_path);
    return `/api/v5/worktrees/file-diff?${qs}`;
  }, [activeTaskId, selectedFile]);

  const fileDiffQ = usePollingResource<WorktreeFileDiffPayload>(
    ['v5-worktree-file-diff', activeTaskId, selectedFile?.path || '', manifest?.head_sha || ''],
    fileDiffUrl,
    { enabled: Boolean(activeTaskId && selectedFile && !selectedFile.binary && manifest?.exists !== false), retry: false },
  );
  const fileDiff = fileDiffQ.data;
  const lineAnnotations = useMemo<DiffLineAnnotation<WorktreeCommentRow>[]>(
    () => (fileDiff?.comments || []).map((c) => ({ side: c.side === 'old' ? 'deletions' : 'additions', lineNumber: Math.max(1, Number(c.line_no || 1)), metadata: c })),
    [fileDiff?.comments],
  );

  const invalidateWorktree = () => {
    if (!activeTaskId) return;
    for (const k of ['v5-worktree-diff', 'v5-worktree-file-diff', 'worktree-comments']) qc.invalidateQueries({ queryKey: [k, activeTaskId] });
    qc.invalidateQueries({ queryKey: ['v5-topology'] });
    onRefresh();
  };

  const wtAction = (key: string, url: string, body: Record<string, unknown>, success: string, onExtra?: () => void) =>
    run(() => apiPost(url, body), {
      key,
      success,
      onSuccess: () => {
        onExtra?.();
        invalidateWorktree();
      },
    });

  const handleConfirmMerge = () => {
    if (!activeTaskId) return;
    void run(() => apiPost<{ ok?: boolean; code?: string; error?: string }>('/api/worktrees/merge', { task_id: activeTaskId, confirmed: true, require_verified: true }), {
      key: 'merge',
      onSuccess: (res) => {
        if (res?.code === 'APPROVAL_REQUIRED') toast.info(res.error || tr(lang, 'Approval item created in Attention Rail', '已生成安全审批项，请在左侧审批栏确认'));
        else toast.success(tr(lang, 'Branch verified & merged', '已通过审阅与验真并合并到主干'));
        setMergeConfirmOpen(false);
        invalidateWorktree();
      },
    });
  };

  const handleSubmitComment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeTaskId || !selectedFile || !commentBody.trim()) return;
    void wtAction('comment', '/api/worktrees/comments/add', { task_id: activeTaskId, file_path: selectedFile.path, line_no: Math.max(1, Number(composer.line || 1)), side: composer.side, author: 'reviewer', body: commentBody.trim() }, tr(lang, 'Inline review note added', '已保存行级代码批注'), () => {
      setCommentBody('');
      setComposer((p) => ({ ...p, open: false }));
      setDraftCommentAnchor(null);
    });
  };

  const sendRework = () => {
    if (!activeTaskId) return;
    void wtAction('rework', '/api/worktrees/rework', { task_id: activeTaskId, extra_note: reworkNote.trim() }, tr(lang, 'Rework feedback dispatched to agent', '已将修改意见返工派发给对应助手'), () => setReworkNote(''));
  };

  if (!activeTaskId) {
    return (
      <div className="workbench-pane h-full flex flex-col items-center justify-center p-6 text-center">
        <GitBranch className="w-7 h-7 text-[var(--text-muted)] mb-2" />
        <p className="text-[13px] font-medium text-[var(--text-primary)]">{tr(lang, 'No active isolated worktree selected', '当前无选中的隔离代码分支')}</p>
        <p className="text-xs text-[var(--text-muted)] mt-1 max-w-md">{tr(lang, 'Create or select a branch worktree from the left rail to inspect file diffs, attach line comments, and verify merges.', '从左侧选择活跃隔离分支或派发支持 worktree 的任务后，可在此直接逐行审查代码改动并签收合并。')}</p>
        {onOpenTopology && (
          <ActionButton variant="ghost" size="sm" data-action="empty-open-topology" icon={<GitMerge className="w-3.5 h-3.5 text-[var(--sky-accent)]" />} onClick={onOpenTopology} className="mt-4">
            {tr(lang, 'Open Spatial Topology (Ctrl+G)', '查看空间拓扑与碰撞矩阵 (Ctrl+G)')}
          </ActionButton>
        )}
      </div>
    );
  }

  const reviewLabel = manifest?.review_status === 'reviewed_current' ? tr(lang, 'Reviewed', '已审阅 HEAD') : manifest?.review_status === 'stale_head' ? tr(lang, 'Stale Review', '代码已更新需复审') : tr(lang, 'Unreviewed', '待审阅');
  const reviewTone = manifest?.review_status === 'reviewed_current' ? 'ok' : manifest?.review_status === 'stale_head' ? 'warn' : 'neutral';
  const openCommentsCount = files.reduce((s, f) => s + (f.open_comments || 0), 0);
  const anchorLine = (lineNo: number, side: 'deletions' | 'additions') => {
    if (activeTaskId && selectedFile) setDraftCommentAnchor({ taskId: activeTaskId, filePath: selectedFile.path, lineNo: Math.max(1, lineNo), side: side === 'deletions' ? 'old' : 'new' });
  };

  return (
    <div className="workbench-pane h-full flex flex-col overflow-hidden text-xs">
      <div className="px-3 py-2 hairline-b flex flex-wrap items-center justify-between gap-2 shrink-0 bg-[var(--bg-solid)]">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {worktrees.length > 0 ? (
            <select aria-label={tr(lang, 'Active worktree branch', '切换代码分支')} value={activeTaskId} onChange={(e) => onSelectWorktree?.(e.target.value)} className="px-2 py-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] font-mono text-[11px] text-[var(--text-primary)] max-w-[230px]">
              {worktrees.map((w) => <option key={w.task_id} value={w.task_id}>{w.branch_name} ({w.member})</option>)}
            </select>
          ) : (
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-[var(--text-primary)]"><GitBranch className="w-3.5 h-3.5 text-[var(--sky-accent)]" />{manifest?.branch_name || activeTaskId}</span>
          )}
          {manifest?.head_sha && <Badge mono>HEAD {manifest.head_sha.slice(0, 7)}</Badge>}
          <Badge tone={reviewTone} data-review-status={manifest?.review_status || 'unreviewed'}>{reviewLabel}</Badge>
          {manifest?.dirty && <Badge tone="warn" mono>{tr(lang, 'Dirty WT', '未提交改动')}</Badge>}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex items-center p-0.5 rounded-md subtle-band border border-[var(--border-hairline)]">
            {([['split', Columns2, tr(lang, 'Split', '双栏')], ['unified', Rows3, tr(lang, 'Unified', '单栏')]] as const).map(([mode, Icon, label]) => (
              <button key={mode} type="button" onClick={() => setDiffStyle(mode)} className={`btn-press inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] ${diffStyle === mode ? 'bg-[var(--bg-solid)] text-[var(--text-primary)] font-medium' : 'text-[var(--text-muted)]'}`}>
                <Icon className="w-3 h-3" />{label}
              </button>
            ))}
          </div>
          <ActionButton variant="ghost" size="xs" data-action="open-comment-composer" disabled={!selectedFile} icon={<MessageSquarePlus className="w-3 h-3" />} onClick={() => setComposer((p) => ({ ...p, open: !p.open }))}>{tr(lang, 'Comment', '行级批注')}</ActionButton>
          <ActionButton variant="ghost" size="xs" disabled={busy} icon={<TerminalSquare className="w-3 h-3" />} onClick={() => wtAction('verify', '/api/worktrees/verify', { task_id: activeTaskId, preset: 'auto' }, tr(lang, 'Branch checks passed', '分支验真测试通过'))}>{tr(lang, 'Verify', '运行验真')}</ActionButton>
          <ActionButton variant="sky" size="xs" data-action="mark-reviewed" disabled={busy || manifest?.exists === false} icon={<CheckCircle2 className="w-3 h-3" />} onClick={() => wtAction('review', '/api/worktrees/review', { task_id: activeTaskId }, tr(lang, 'HEAD marked as reviewed', '已签收当前分支 HEAD 审阅状态'))}>{tr(lang, 'Mark Reviewed', '签收已审阅')}</ActionButton>
          <div className="inline-flex items-center gap-1">
            <input
              type="text"
              data-input="rework-note"
              aria-label={tr(lang, 'Rework note for agent', '给助手的返工意见')}
              value={reworkNote}
              onChange={(e) => setReworkNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy && (openCommentsCount > 0 || reworkNote.trim())) {
                  e.preventDefault();
                  sendRework();
                }
              }}
              placeholder={tr(lang, 'Rework note...', '返工补充说明...')}
              className="w-32 sm:w-40 px-2 py-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            <ActionButton variant="ghost" size="xs" data-action="send-rework" disabled={busy || (openCommentsCount === 0 && !reworkNote.trim())} icon={<RotateCcw className="w-3 h-3" />} onClick={sendRework}>
              {tr(lang, 'Rework', '打回返工')}{openCommentsCount > 0 && <span className="font-mono text-[10px]">({openCommentsCount})</span>}
            </ActionButton>
          </div>
          <ActionButton variant="accent" size="xs" data-action="verified-merge" disabled={busy || manifest?.exists === false} icon={<GitMerge className="w-3 h-3" />} onClick={() => setMergeConfirmOpen(true)}>{tr(lang, 'Verified Merge', '验真合入')}</ActionButton>
        </div>
      </div>

      {manifest?.tamper_scan?.tampered && (
        <div className="px-3 py-2 hairline-b bg-[var(--status-err-bg)] text-[var(--status-err)] flex items-start gap-2 shrink-0">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="min-w-0 space-y-0.5">
            <div className="font-semibold text-[11px]">{tr(lang, `Test integrity warning: ${manifest.tamper_scan.findings_count} weakening edit(s) detected`, `测试防篡改告警：在测试改动中检测到 ${manifest.tamper_scan.findings_count} 处弱化/跳过特征`)}</div>
            {manifest.tamper_scan.findings.slice(0, 3).map((f, idx) => <div key={idx} className="font-mono text-[10px] truncate">[{f.rule}] {f.excerpt || f.line_text || f.file || ''}</div>)}
          </div>
        </div>
      )}

      {composer.open && selectedFile && (
        <form onSubmit={handleSubmitComment} className="px-3 py-2 hairline-b bg-[var(--bg-subtle)] flex flex-wrap items-center gap-2 shrink-0">
          <span className="font-mono text-[11px] text-[var(--text-secondary)] truncate max-w-[200px]">{selectedFile.path}</span>
          <label className="inline-flex items-center gap-1 text-[11px]">
            <span>L</span>
            <input type="number" min={1} data-input="comment-line" value={composer.line} onChange={(e) => setComposer((p) => ({ ...p, line: Math.max(1, Number(e.target.value || 1)) }))} className="w-14 px-1.5 py-0.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-solid)] font-mono text-[11px]" />
          </label>
          <select aria-label="Diff side" value={composer.side} onChange={(e) => setComposer((p) => ({ ...p, side: e.target.value === 'old' ? 'old' : 'new' }))} className="px-1.5 py-0.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-solid)] text-[11px]">
            <option value="new">{tr(lang, 'New (+)', '新代码 (+)')}</option>
            <option value="old">{tr(lang, 'Old (-)', '旧代码 (-)')}</option>
          </select>
          <input type="text" data-input="comment-body" value={commentBody} onChange={(e) => setCommentBody(e.target.value)} placeholder={tr(lang, 'Write concrete line feedback for the agent...', '输入精确修改建议（将锚定到指定代码行）...')} className="flex-1 min-w-[200px] px-2.5 py-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-solid)] text-xs text-[var(--text-primary)]" />
          <ActionButton type="submit" variant="accent" size="xs" data-action="submit-comment" disabled={busy || !commentBody.trim()}>{tr(lang, 'Save Note', '保存批注')}</ActionButton>
        </form>
      )}

      <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        <div className="w-full max-h-36 md:max-h-none md:w-[196px] shrink-0 border-b md:border-b-0 md:border-r border-[var(--border-hairline)] flex flex-col overflow-hidden bg-[var(--bg-solid)]">
          <div className="px-2.5 py-1.5 hairline-b flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>{tr(lang, `${files.length} changed files`, `${files.length} 个变更文件`)}</span>
            <span className="font-mono text-[10px]">+{manifest?.total_additions || 0} / -{manifest?.total_deletions || 0}</span>
          </div>
          <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-hairline)]">
            {manifestQ.isLoading ? (
              <div className="p-3 text-[11px] text-[var(--text-muted)]">{tr(lang, 'Loading changed files...', '正在读取变更文件列表...')}</div>
            ) : manifestQ.isError ? (
              <div className="p-3 space-y-2 text-[11px] text-[var(--status-err)]">
                <p>{tr(lang, 'Failed to read branch manifest.', '读取工作树变更清单失败。')}</p>
                <ActionButton variant="ghost" size="xs" icon={<RotateCcw className="w-3 h-3" />} onClick={() => manifestQ.refetch()}>{tr(lang, 'Retry', '重试')}</ActionButton>
              </div>
            ) : files.length === 0 ? (
              <div className="p-3 text-[11px] text-[var(--text-muted)]">{tr(lang, 'Clean diff against base ref.', '相比基线暂无代码变更')}</div>
            ) : files.map((f) => {
              const active = selectedFile?.path === f.path;
              const fileName = f.path.split('/').pop() || f.path;
              const dirPath = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
              return (
                <button key={f.path} type="button" data-diff-file={f.path} onClick={() => setSelectedFile(activeTaskId, f.path)} className={`w-full text-left px-2.5 py-2 border-l-2 transition-colors ${active ? 'border-l-[var(--sky-accent)] bg-[var(--bg-active)]' : 'border-l-transparent hover:bg-[var(--bg-hover)]'}`}>
                  <div className="flex items-center justify-between gap-1">
                    <span className="inline-flex items-center gap-1 min-w-0 font-mono text-[11px] font-medium text-[var(--text-primary)]"><FileCode2 className="w-3 h-3 shrink-0 text-[var(--text-muted)]" /><span className="truncate">{fileName}</span></span>
                    <Badge tone={statusTone(f.risk)} mono className="uppercase px-1 py-0 text-[9px] shrink-0">{f.risk}</Badge>
                  </div>
                  {dirPath && <div className="mt-0.5 font-mono text-[10px] text-[var(--text-muted)] truncate">{dirPath}</div>}
                  <div className="mt-1 flex items-center justify-between text-[10px] font-mono text-[var(--text-muted)]">
                    <span>+{f.additions} -{f.deletions}</span>
                    {f.open_comments > 0 && <Badge tone="warn" mono className="px-1 py-0 text-[10px]">{tr(lang, `${f.open_comments} open`, `${f.open_comments} 待处理`)}</Badge>}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex-1 min-w-0 overflow-auto bg-[var(--bg-solid)]">
          {!selectedFile ? (
            <div className="h-full flex items-center justify-center p-6 text-xs text-[var(--text-muted)]">{manifest?.exists === false ? tr(lang, 'Worktree directory has been cleaned.', '该分支工作目录已清理。') : tr(lang, 'Select a modified file on the left to inspect diff.', '从左侧选择变更文件查看语法高亮 Diff。')}</div>
          ) : selectedFile.binary ? (
            <div className="p-6 text-xs text-[var(--text-muted)]">{tr(lang, `Binary file skipped: ${selectedFile.path}`, `二进制文件跳过对比：${selectedFile.path}`)}</div>
          ) : fileDiffQ.isLoading ? (
            <div className="p-6 text-xs text-[var(--text-muted)]">{tr(lang, 'Highlighting file diff...', '正在渲染代码差异...')}</div>
          ) : fileDiffQ.isError ? (
            <div className="p-6 text-xs text-[var(--status-err)]">{String((fileDiffQ.error as Error)?.message || tr(lang, 'Failed to load file diff', '读取文件对比失败'))}</div>
          ) : fileDiff ? (
            <div className="min-h-full" data-diff-rendered={fileDiff.path}>
              {fileDiff.truncated && <div className="px-3 py-1.5 bg-[var(--status-warn-bg)] text-[var(--status-warn)] text-[11px] hairline-b">{tr(lang, 'Large file preview truncated at 512 KB.', '大文件超过 512 KB 预览上限，已截断显示。')}</div>}
              <MultiFileDiff<WorktreeCommentRow>
                oldFile={{ name: fileDiff.prev_path || fileDiff.path, contents: fileDiff.oldContent || '', cacheKey: `${activeTaskId}:${fileDiff.path}:old:${manifest?.head_sha || ''}` }}
                newFile={{ name: fileDiff.path, contents: fileDiff.newContent || '', cacheKey: `${activeTaskId}:${fileDiff.path}:new:${manifest?.head_sha || ''}` }}
                disableWorkerPool
                lineAnnotations={lineAnnotations}
                options={{
                  theme: { light: 'github-light', dark: 'github-dark' },
                  themeType: theme,
                  diffStyle,
                  overflow: 'scroll',
                  preferredHighlighter: 'shiki-js',
                  hunkSeparators: 'line-info',
                  lineDiffType: 'word-alt',
                  enableGutterUtility: true,
                  onGutterUtilityClick: (range) => anchorLine(range.start, range.side ?? 'additions'),
                  onLineNumberClick: ({ lineNumber, annotationSide }) => anchorLine(lineNumber, annotationSide),
                }}
                renderAnnotation={(annotation) => {
                  const c = annotation.metadata;
                  return (
                    <div data-comment-id={c.id} className="my-1.5 mx-2 p-2.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-solid)] text-[12px] shadow-xs flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 font-mono text-[10px]">
                          <span className="font-semibold text-[var(--text-primary)]">{c.author}</span>
                          <span className="text-[var(--text-muted)]">L{c.line_no ?? annotation.lineNumber}</span>
                          <Badge tone={c.status === 'resolved' ? 'ok' : 'warn'} mono>{formatStateLabel(lang, c.status)}</Badge>
                        </div>
                        <p className="text-[12px] text-[var(--text-primary)] leading-snug">{c.body}</p>
                      </div>
                      <ActionButton variant="ghost" size="xs" icon={<ShieldCheck className="w-3 h-3" />} onClick={() => wtAction(`resolve:${c.id}`, '/api/worktrees/comments/resolve', { comment_id: c.id, status: c.status === 'resolved' ? 'open' : 'resolved' }, '')} className="shrink-0">
                        {c.status === 'resolved' ? tr(lang, 'Reopen', '重开') : tr(lang, 'Resolve', '已解决')}
                      </ActionButton>
                    </div>
                  );
                }}
              />
            </div>
          ) : null}
        </div>
      </div>

      <ConfirmModal open={mergeConfirmOpen} title={tr(lang, 'Confirm Verified Merge?', '确认严格验真并合并到主干？')} description={tr(lang, 'Validates reviewed HEAD SHA and passing tests (require_verified=true) before fast-forward or merge commit.', '合并前将严格核验当前 HEAD 已人工签收审阅且测试全绿（require_verified=true），否则自动拦截。')} confirmLabel={tr(lang, 'Merge Verified', '确认合并')} cancelLabel={tr(lang, 'Cancel', '取消')} danger={false} busy={busyKey === 'merge'} onConfirm={handleConfirmMerge} onCancel={() => setMergeConfirmOpen(false)} />
    </div>
  );
}
