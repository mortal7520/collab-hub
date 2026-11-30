import { lazy, Suspense, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, Search } from 'lucide-react';
import { ErrorBoundary, PanelSkeleton } from '../components/ErrorBoundary';
import { apiGet } from '../lib/api';
import { Lang, escapeMarkmapText, tr } from '../lib/i18n';

const MarkmapCard = lazy(() => import('../viz/MarkmapCard'));

interface SkillsViewProps {
  lang: Lang;
  projectDir: string;
}

export function SkillsView({ lang, projectDir }: SkillsViewProps) {
  const [guideQ, setGuideQ] = useState('');

  const skillsQuery = useQuery({
    queryKey: ['skills-hub'],
    queryFn: () => apiGet<{ skills: Array<{ name: string; title?: string; description: string; canonical_client: string; secret_inline?: boolean }> }>('/api/skills-hub'),
  });
  const guidesQuery = useQuery({
    queryKey: ['skills-guides', guideQ],
    queryFn: () => apiGet<{ matches: Array<{ id: string; name: string; topic: string; when_to_use: string; path: string }> }>(`/api/skills/guides?q=${encodeURIComponent(guideQ)}`),
  });
  const parityQuery = useQuery({
    queryKey: ['rule-parity', projectDir],
    queryFn: () => apiGet<{ in_sync: boolean; missing_core: string[]; files: Array<{ path: string; exists: boolean; lines: number; sha256: string | null; directives: string[] }> }>('/api/v4/rules/parity'),
  });

  const skills = skillsQuery.data?.skills || [];
  const guides = guidesQuery.data?.matches || [];
  const parity = parityQuery.data;

  const mindmapMd = useMemo(() => {
    const skillLines = skills.slice(0, 10).map((s) => `  - **${escapeMarkmapText(s.name)}** (${escapeMarkmapText(s.canonical_client)})`).join('\n');
    const guideLines = guides.slice(0, 8).map((g) => `  - [${escapeMarkmapText(g.topic)}] ${escapeMarkmapText(g.name)}`).join('\n');
    const ruleLines = (parity?.files || []).map((f) => `  - ${escapeMarkmapText(f.path)}: ${f.exists ? `${f.lines}L (${escapeMarkmapText(f.sha256)})` : 'missing'}`).join('\n');
    return `# Skills & Rules Knowledge Map\n- Reusable Guides\n${guideLines || '  - None'}\n- Installed Skills\n${skillLines || '  - None'}\n- Cross-Client Rules\n${ruleLines || '  - None'}`;
  }, [skills, guides, parity]);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-6 surface-panel rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold">{tr(lang, 'Cross-Client Rule Parity Checker', '跨客户端规则文件一致性巡检')}</h2>
            <span className={`flex items-center gap-1 font-mono text-[11px] ${parity?.in_sync ? 'text-[var(--status-ok)]' : 'text-[var(--status-warn)]'}`}>
              {parity?.in_sync ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}
              {parity?.in_sync ? tr(lang, 'In Sync', '已对齐') : tr(lang, 'Drift / Missing', '存在差异或缺失')}
            </span>
          </div>
          <div className="space-y-2 text-xs">
            {(parity?.files || []).map((f) => (
              <div key={f.path} className="p-2.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] flex items-center justify-between gap-2">
                <div>
                  <div className="font-mono text-[11px]">{f.path}</div>
                  <div className="text-[10px] text-[var(--text-muted)]">
                    {f.exists ? `${f.lines} lines | directives: ${f.directives.join(', ') || 'none'}` : 'Not present'}
                  </div>
                </div>
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-elevated)]">
                  {f.sha256 || 'missing'}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="xl:col-span-6 surface-panel rounded-xl p-4 space-y-2">
          <h3 className="text-xs font-semibold">{tr(lang, 'Interactive Skills & Rules Mindmap (Markmap)', 'Skills 与规范交互式脑图')}</h3>
          <ErrorBoundary fallbackLabel="Markmap">
            <Suspense fallback={<PanelSkeleton height="280px" />}>
              <MarkmapCard markdown={mindmapMd} height="280px" />
            </Suspense>
          </ErrorBoundary>
        </div>
      </div>

      <div className="surface-panel rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold">{tr(lang, 'Cross-Project Reusable Asset Pointers', '跨项目可复用经验指引（按需只给指针）')}</h3>
            <p className="text-[11px] text-[var(--text-muted)]">{tr(lang, 'Zero context bloat: inspect path & when-to-use without dumping full docs.', '不向主上下文灌全文，只精准指明路标和适用场景。')}</p>
          </div>
          <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-[var(--bg-canvas)] border border-[var(--border-hairline)] w-64">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
            <input
              value={guideQ}
              onChange={(e) => setGuideQ(e.target.value)}
              placeholder={tr(lang, 'Filter guides (ui, motion, review)...', '过滤指引（ui / 动效 / 审查）...')}
              className="bg-transparent outline-none text-xs w-full"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5 text-xs">
          {guides.map((g) => (
            <div key={g.id} className="p-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium truncate">{g.name}</span>
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] text-[var(--text-secondary)]">{g.topic}</span>
              </div>
              <div className="text-[11px] text-[var(--text-secondary)] line-clamp-2">{g.when_to_use}</div>
              <div className="font-mono text-[10px] text-[var(--text-muted)] truncate">{g.path}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
