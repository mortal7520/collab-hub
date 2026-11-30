import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, Database, HeartPulse, Plus, Wrench } from 'lucide-react';
import { toast } from 'sonner';
import { DetailDrawer } from '../components/DetailDrawer';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiGet, apiPost } from '../lib/api';
import { Lang, escapeMarkmapText, tr } from '../lib/i18n';

const MarkmapCard = lazy(() => import('../viz/MarkmapCard'));

interface SystemViewProps {
  lang: Lang;
  projectDir: string;
}

export function SystemView({ lang, projectDir }: SystemViewProps) {
  const [tab, setTab] = useState<'memory' | 'toolkit' | 'doctor'>('memory');
  const [memDrawer, setMemDrawer] = useState(false);
  const [memTitle, setMemTitle] = useState('');
  const [memSlug, setMemSlug] = useState('');
  const [memContent, setMemContent] = useState('');
  const [toolkitOut, setToolkitOut] = useState<string>('');
  const [grepPattern, setGrepPattern] = useState('');

  const activeProject = useMemo(() => {
    const clean = String(projectDir || '').trim().replace(/[\\/]+$/, '');
    if (!clean) return '';
    return clean.split(/[\\/]/).pop() || '';
  }, [projectDir]);

  const [memProject, setMemProject] = useState(() => activeProject || 'default');
  useEffect(() => {
    if (activeProject) setMemProject(activeProject);
  }, [activeProject]);

  const freshnessQuery = useQuery({
    queryKey: ['v4-mem-freshness', projectDir, activeProject],
    queryFn: () => {
      const qs = new URLSearchParams();
      if (projectDir) qs.set('project_dir', projectDir);
      if (activeProject) qs.set('project', activeProject);
      const q = qs.toString();
      return apiGet<{ total_notes: number; stale_count: number; speculative_count: number; notes: Array<{ slug: string; title: string; trust_tier: string; freshness_status: string; missing_paths: string[] }> }>(
        q ? `/api/v4/memory/freshness?${q}` : '/api/v4/memory/freshness',
      );
    },
  });
  const memQuery = useQuery({
    queryKey: ['memory-list', activeProject],
    queryFn: () => apiGet<{ results: Array<{ slug: string; title: string; trust_tier: string; preview: string; updated_at: string }> }>(
      activeProject ? `/api/memory?project=${encodeURIComponent(activeProject)}` : '/api/memory',
    ),
  });
  const doctorQuery = useQuery({
    queryKey: ['doctor'],
    queryFn: () => apiGet<{ overall: string; pass_count: number; total_checks: number; checks: Array<{ id: string; status: string; detail: string }> }>('/api/doctor'),
  });
  const eventsQuery = useQuery({
    queryKey: ['events-list'],
    queryFn: () => apiGet<{ events: Array<{ id: number; event_type: string; actor: string; created_at: string }> }>('/api/events?limit=20'),
  });

  const memMindmap = useMemo(() => {
    const notes = memQuery.data?.results || [];
    const items = notes.slice(0, 12).map((n) => `- [${escapeMarkmapText(n.trust_tier)}] **${escapeMarkmapText(n.title || n.slug)}**`).join('\n');
    return `# Project Governed Memory\n${items || '- Empty'}`;
  }, [memQuery.data]);

  const writeMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memSlug.trim() || !memContent.trim()) return;
    try {
      await apiPost('/api/memory/write', {
        project: memProject.trim() || activeProject || 'default',
        slug: memSlug.trim(),
        title: memTitle.trim() || memSlug.trim(),
        content: memContent.trim(),
        trust_tier: 'observed',
      });
      toast.success(tr(lang, 'Memory saved', '项目记忆已写入'));
      setMemDrawer(false);
      setMemSlug('');
      setMemTitle('');
      setMemContent('');
      memQuery.refetch();
      freshnessQuery.refetch();
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  const runAstSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!grepPattern.trim()) return;
    try {
      const res = await apiPost('/api/toolkit/ast', { pattern: grepPattern.trim(), project_dir: projectDir || undefined });
      setToolkitOut(JSON.stringify(res, null, 2));
    } catch (err) {
      toast.error(String((err as Error).message || err));
    }
  };

  return (
    <div className="space-y-4">
      <div className="surface-panel rounded-xl p-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-xs">
          {([
            { id: 'memory', icon: Database, label: tr(lang, 'Governed Memory & Freshness', '治理记忆与保鲜巡检') },
            { id: 'toolkit', icon: Wrench, label: tr(lang, 'Jailed Toolkit', '目录受限工程工具') },
            { id: 'doctor', icon: HeartPulse, label: tr(lang, 'Doctor & Audit Stream', '系统体检与审计流') },
          ] as const).map((tItem) => {
            const Icon = tItem.icon;
            return (
              <button
                key={tItem.id}
                type="button"
                onClick={() => setTab(tItem.id)}
                className={`btn-press flex items-center gap-1.5 px-3 py-1 rounded-md ${tab === tItem.id ? 'bg-[var(--bg-active)] text-[var(--text-primary)] font-medium' : 'text-[var(--text-secondary)]'}`}
              >
                <Icon className="w-3.5 h-3.5" />{tItem.label}
              </button>
            );
          })}
        </div>
        {tab === 'memory' && (
          <button
            type="button"
            onClick={() => setMemDrawer(true)}
            className="btn-press flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] text-xs font-medium"
          >
            <Plus className="w-3.5 h-3.5" />{tr(lang, 'Write Memory Note', '写入项目记忆')}
          </button>
        )}
      </div>

      {tab === 'memory' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
          <div className="xl:col-span-7 surface-panel rounded-xl p-4 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold">{tr(lang, 'Memory Freshness & Poison Guard', '路径失效巡检与外部防投毒')}</span>
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                stale={freshnessQuery.data?.stale_count || 0} | speculative={freshnessQuery.data?.speculative_count || 0}
              </span>
            </div>
            <div className="space-y-2 text-xs max-h-[340px] overflow-y-auto">
              {(freshnessQuery.data?.notes || []).map((n) => (
                <div key={n.slug} className="p-2.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium truncate">{n.title || n.slug}</div>
                    <div className="font-mono text-[10px] text-[var(--text-muted)]">
                      tier={n.trust_tier} {n.missing_paths.length ? `| missing: ${n.missing_paths.join(', ')}` : ''}
                    </div>
                  </div>
                  <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${
                    n.freshness_status === 'fresh' ? 'bg-emerald-500/15 text-[var(--status-ok)]' : 'bg-amber-500/15 text-[var(--status-warn)]'
                  }`}>
                    {n.freshness_status}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="xl:col-span-5 surface-panel rounded-xl p-4 space-y-2">
            <h3 className="text-xs font-semibold">{tr(lang, 'Memory Lineage Mindmap', '记忆知识脑图')}</h3>
            <ErrorBoundary fallbackLabel="Memory Mindmap">
              <Suspense fallback={<PanelSkeleton height="280px" />}>
                <MarkmapCard markdown={memMindmap} height="280px" />
              </Suspense>
            </ErrorBoundary>
          </div>
        </div>
      )}

      {tab === 'toolkit' && (
        <div className="surface-panel rounded-xl p-4 space-y-3 text-xs">
          <h3 className="font-semibold">{tr(lang, 'Directory-Jailed AST-Grep Search', '目录安全隔离代码搜索')}</h3>
          <form onSubmit={runAstSearch} className="flex gap-2">
            <input
              value={grepPattern}
              onChange={(e) => setGrepPattern(e.target.value)}
              placeholder={tr(lang, 'AST pattern (e.g. handleV4Routes)...', '输入结构搜索词...')}
              className="flex-1 px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono"
            />
            <button type="submit" className="btn-press px-3 py-1.5 rounded bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium">
              {tr(lang, 'Run Search', '执行扫描')}
            </button>
          </form>
          {toolkitOut && (
            <pre className="p-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono text-[11px] max-h-72 overflow-auto">
              {toolkitOut}
            </pre>
          )}
        </div>
      )}

      {tab === 'doctor' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
          <div className="xl:col-span-6 surface-panel rounded-xl p-4 space-y-2.5 text-xs">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold">{tr(lang, 'System Health Checks', '系统全项体检')}</h3>
              <span className="font-mono text-[11px]">{doctorQuery.data?.overall || 'unknown'}</span>
            </div>
            {(doctorQuery.data?.checks || []).map((c) => (
              <div key={c.id} className="p-2 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-mono text-[11px]">{c.id}</div>
                  <div className="text-[11px] text-[var(--text-muted)] truncate">{c.detail}</div>
                </div>
                <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${
                  c.status === 'pass' ? 'bg-emerald-500/15 text-[var(--status-ok)]' : (c.status === 'fail' ? 'bg-red-500/15 text-[var(--status-err)]' : 'bg-amber-500/15 text-[var(--status-warn)]')
                }`}>
                  {c.status}
                </span>
              </div>
            ))}
          </div>

          <div className="xl:col-span-6 surface-panel rounded-xl p-4 space-y-2.5 text-xs">
            <h3 className="font-semibold flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 text-[var(--status-ok)]" />
              {tr(lang, 'Live Audit Event Feed', '实时审计事件流')}
            </h3>
            <div className="space-y-1.5 max-h-80 overflow-y-auto">
              {(eventsQuery.data?.events || []).map((ev) => (
                <div key={ev.id} className="p-2 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] flex items-center justify-between font-mono text-[11px]">
                  <span className="truncate">{ev.event_type} ({ev.actor})</span>
                  <span className="text-[10px] text-[var(--text-muted)]">{ev.created_at.slice(11, 19)}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <DetailDrawer open={memDrawer} title={tr(lang, 'Write Governed Memory', '写入项目受控记忆')} onClose={() => setMemDrawer(false)}>
        <form onSubmit={writeMemory} className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span>{tr(lang, 'Project Scope', '所属项目')}</span>
            <input value={memProject} onChange={(e) => setMemProject(e.target.value)} placeholder="default" className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <label className="block space-y-1">
            <span>Slug</span>
            <input value={memSlug} onChange={(e) => setMemSlug(e.target.value)} placeholder="decision-auth-flow" className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <label className="block space-y-1">
            <span>{tr(lang, 'Title', '标题')}</span>
            <input value={memTitle} onChange={(e) => setMemTitle(e.target.value)} placeholder="Auth Contract Notes" className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]" />
          </label>
          <label className="block space-y-1">
            <span>Markdown</span>
            <textarea rows={5} value={memContent} onChange={(e) => setMemContent(e.target.value)} className="w-full px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)] font-mono" />
          </label>
          <button type="submit" className="btn-press w-full py-2 rounded-md bg-[var(--accent-primary)] text-[var(--accent-primary-fg)] font-medium">
            {tr(lang, 'Save Note', '保存笔记')}
          </button>
        </form>
      </DetailDrawer>
    </div>
  );
}
