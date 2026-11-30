import { useEffect, useRef, useState } from 'react';
import { getFonts, Infographic, registerTemplate, setDefaultFont } from '@antv/infographic';
import { Code2, Sparkles } from 'lucide-react';
import { Lang, tr } from '../lib/i18n';

function stripRemoteInfographicFonts() {
  for (const fontEntry of getFonts()) {
    if (fontEntry && typeof fontEntry === 'object') {
      fontEntry.baseUrl = '';
      if (fontEntry.fontWeight && typeof fontEntry.fontWeight === 'object') {
        for (const weightKey of Object.keys(fontEntry.fontWeight)) {
          delete (fontEntry.fontWeight as Record<string, unknown>)[weightKey];
        }
      }
    }
  }
  setDefaultFont('Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif');
}

stripRemoteInfographicFonts();
registerTemplate('collab-grid-2x2', {
  design: {
    title: 'default',
    structure: { type: 'list-grid', columns: 2, gap: 18 },
    items: [{ type: 'badge-card' }],
  },
});

interface InfographicItem {
  label: string;
  value: string;
  desc: string;
}

interface InfographicCardProps {
  title: string;
  desc: string;
  items: InfographicItem[];
  theme: 'dark' | 'light';
  lang: Lang;
}

export default function InfographicCard({ title, desc, items, theme, lang }: InfographicCardProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [showText, setShowText] = useState(false);
  const [renderFailed, setRenderFailed] = useState(false);

  useEffect(() => {
    if (showText) return;
    const el = hostRef.current;
    if (!el) return;
    el.innerHTML = '';
    setRenderFailed(false);

    let instance: Infographic | null = null;
    try {
      stripRemoteInfographicFonts();
registerTemplate('collab-grid-2x2', {
  design: {
    title: 'default',
    structure: { type: 'list-grid', columns: 2, gap: 18 },
    items: [{ type: 'badge-card' }],
  },
});
      instance = new Infographic({
        container: el,
        width: '100%',
        height: 220,
        template: items.length === 4 ? 'collab-grid-2x2' : 'list-grid-badge-card',
        theme: theme === 'dark' ? 'dark' : 'default',
        data: {
          title,
          desc,
          items: items.map((it) => ({
            label: `${it.label}: ${it.value}`,
            desc: it.desc,
          })),
        },
      });
      instance.render();
    } catch {
      setRenderFailed(true);
    }

    return () => {
      try { instance?.destroy(); } catch {}
      if (el) el.innerHTML = '';
    };
  }, [title, desc, items, theme, showText]);

  return (
    <div className="surface-panel rounded-xl p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Sparkles className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" />
          <div className="min-w-0">
            <h3 className="text-xs font-semibold truncate">{title}</h3>
            <p className="text-[11px] text-[var(--text-muted)] truncate">{desc}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setShowText((s) => !s)}
          className="btn-press flex items-center gap-1 px-2 py-1 rounded text-[11px] border border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] shrink-0"
        >
          <Code2 className="w-3 h-3" />
          {showText ? tr(lang, 'Visual', '图解') : tr(lang, 'Summary', '文字版')}
        </button>
      </div>

      {!showText && !renderFailed ? (
        <div
          ref={hostRef}
          className="w-full min-h-[220px] rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] overflow-hidden"
        />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          {items.map((it) => (
            <div key={it.label} className="p-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
              <div className="text-[11px] text-[var(--text-muted)]">{it.label}</div>
              <div className="text-base font-semibold tabular mt-0.5">{it.value}</div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-1">{it.desc}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
