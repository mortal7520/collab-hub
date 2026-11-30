export interface DeclarativeSpec {
  type: 'grid_stats' | 'table' | 'checklist' | 'risk_matrix';
  title: string;
  subtitle?: string;
  items?: Array<{ label: string; value?: string; status?: 'ok' | 'warn' | 'err'; done?: boolean; owner?: string }>;
  columns?: string[];
  rows?: string[][];
}

export function GenerativeCard({ spec }: { spec: DeclarativeSpec }) {
  return (
    <div className="surface-panel rounded-xl p-4 space-y-3">
      <div>
        <h3 className="text-xs font-semibold text-[var(--text-primary)]">{spec.title}</h3>
        {spec.subtitle && <p className="text-[11px] text-[var(--text-muted)] mt-0.5">{spec.subtitle}</p>}
      </div>

      {spec.type === 'grid_stats' && spec.items && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          {spec.items.map((it) => (
            <div key={it.label} className="p-2.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
              <div className="text-[11px] text-[var(--text-muted)]">{it.label}</div>
              <div className="text-sm font-semibold tabular mt-0.5">{it.value}</div>
            </div>
          ))}
        </div>
      )}

      {spec.type === 'checklist' && spec.items && (
        <ul className="space-y-1.5 text-xs">
          {spec.items.map((it) => (
            <li key={it.label} className="flex items-center justify-between px-2.5 py-1.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-hairline)]">
              <span className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full ${it.done ? 'bg-[var(--status-ok)]' : 'bg-[var(--status-warn)]'}`} />
                <span className={it.done ? 'line-through text-[var(--text-muted)]' : 'text-[var(--text-primary)]'}>{it.label}</span>
              </span>
              {it.owner && <span className="font-mono text-[11px] text-[var(--text-muted)]">{it.owner}</span>}
            </li>
          ))}
        </ul>
      )}

      {(spec.type === 'table' || spec.type === 'risk_matrix') && spec.columns && spec.rows && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="hairline-b text-[11px] text-[var(--text-muted)]">
                {spec.columns.map((c) => <th key={c} className="py-1.5 pr-3 font-medium">{c}</th>)}
              </tr>
            </thead>
            <tbody>
              {spec.rows.map((row, idx) => (
                <tr key={idx} className="hairline-b last:border-b-0">
                  {row.map((cell, ci) => <td key={ci} className="py-1.5 pr-3 font-mono text-[11px]">{cell}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
