import type { ButtonHTMLAttributes, ComponentType, HTMLAttributes, ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight } from 'lucide-react';
import { useEscapeKey } from '../lib/hooks';

export type Tone = 'ok' | 'warn' | 'err' | 'info' | 'neutral' | 'sky';

const TONE_CLS: Record<Tone, string> = {
  ok: 'bg-[var(--status-ok-bg)] text-[var(--status-ok)]',
  warn: 'bg-[var(--status-warn-bg)] text-[var(--status-warn)]',
  err: 'bg-[var(--status-err-bg)] text-[var(--status-err)]',
  info: 'bg-[var(--status-info-bg)] text-[var(--status-info)]',
  neutral: 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
  sky: 'bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[var(--sky-accent)]',
};

const OK_STATES = new Set(['completed', 'done', 'passed', 'pass', 'valid', 'healthy', 'online', 'ready', 'resolved', 'applied', 'fresh', 'clean']);
const ERR_STATES = new Set(['failed', 'error', 'offline', 'rejected', 'conflict', 'critical', 'high', 'blocked', 'needs_input', 'stalled', 'uncertain', 'paused_budget']);
const WARN_STATES = new Set(['running', 'working', 'dispatched', 'dispatching', 'medium', 'warn', 'stale_head', 'stale', 'drifted', 'open', 'pending']);

export function statusTone(state: string): Tone {
  const s = String(state || '').toLowerCase();
  return OK_STATES.has(s) ? 'ok' : ERR_STATES.has(s) ? 'err' : WARN_STATES.has(s) ? 'warn' : 'neutral';
}

export function Badge({ tone = 'neutral', mono = false, className = '', children, ...rest }: HTMLAttributes<HTMLSpanElement> & { tone?: Tone; mono?: boolean }) {
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium whitespace-nowrap ${mono ? 'font-mono text-[10px]' : ''} ${TONE_CLS[tone]} ${className}`} {...rest}>
      {children}
    </span>
  );
}

type PanelProps = Omit<HTMLAttributes<HTMLElement>, 'title'> & { title?: ReactNode; subtitle?: ReactNode; icon?: ReactNode; right?: ReactNode; padded?: boolean };
export function Panel({ title, subtitle, icon, right, padded = true, className = '', children, ...rest }: PanelProps) {
  return (
    <section className={`paper-card rounded-2xl ${padded ? 'p-4 sm:p-5 space-y-3' : 'overflow-hidden'} ${className}`} {...rest}>
      {(title || right) && (
        <div className={`flex flex-wrap items-center justify-between gap-2 ${padded ? '' : 'px-5 py-4 hairline-b'}`}>
          <div className="min-w-0">
            {title && (
              <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                {icon}
                <span>{title}</span>
              </h2>
            )}
            {subtitle && <p className="text-xs text-[var(--text-muted)] mt-0.5">{subtitle}</p>}
          </div>
          {right && <div className="flex flex-wrap items-center gap-2 shrink-0">{right}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function StatTile({ label, value, sub, valueClass = 'text-[var(--text-primary)]', compact = false }: { label: ReactNode; value: ReactNode; sub?: ReactNode; valueClass?: string; compact?: boolean }) {
  return (
    <div className={compact ? 'p-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]' : 'paper-card rounded-xl p-4'}>
      <div className="text-[11px] font-medium text-[var(--text-muted)]">{label}</div>
      <div className={`${compact ? 'text-lg mt-0.5' : 'text-2xl mt-1'} font-semibold font-mono tabular ${valueClass}`}>{value}</div>
      {sub && <div className="text-[11px] text-[var(--text-secondary)] mt-1">{sub}</div>}
    </div>
  );
}

export function EmptyState({ title, description, action, demoHref, demoLabel, compact = false }: { title?: ReactNode; description: ReactNode; action?: ReactNode; demoHref?: string; demoLabel?: string; compact?: boolean }) {
  return (
    <div className={`rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-xs text-[var(--text-muted)] text-center ${compact ? 'p-4 space-y-2' : 'p-5 space-y-2.5'}`}>
      {title && <div className="text-sm font-semibold text-[var(--text-primary)]">{title}</div>}
      <p className="leading-relaxed max-w-lg mx-auto">{description}</p>
      {(action || (demoHref && demoLabel)) && (
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          {action}
          {demoHref && demoLabel && (
            <a href={demoHref} className="btn-press inline-flex items-center gap-1 px-2.5 py-1 rounded-md ghost-btn text-[11px] font-medium text-[var(--text-primary)]">
              <span>{demoLabel}</span>
              <ArrowUpRight className="w-3 h-3 text-[var(--sky-accent)]" />
            </a>
          )}
        </div>
      )}
    </div>
  );
}

type BtnVariant = 'accent' | 'sky' | 'ghost' | 'ok' | 'danger' | 'emerald' | 'rose';
type BtnSize = 'xs' | 'sm' | 'md';
const BTN_VARIANT: Record<BtnVariant, string> = {
  accent: 'accent-btn font-medium',
  sky: 'sky-btn font-medium',
  ghost: 'ghost-btn',
  ok: 'bg-[var(--status-ok-bg)] text-[var(--status-ok)] font-medium',
  danger: 'bg-[var(--status-err)] text-white font-medium hover:opacity-90',
  emerald: 'bg-emerald-600 text-white font-medium',
  rose: 'bg-rose-600 text-white font-medium',
};
const BTN_SIZE: Record<BtnSize, string> = {
  xs: 'px-2 py-0.5 rounded text-[11px]',
  sm: 'px-2.5 py-1 rounded-lg text-[11px]',
  md: 'px-3.5 py-1.5 rounded-xl text-xs',
};

export function ActionButton({ variant = 'ghost', size = 'sm', icon, busy = false, disabled, className = '', children, type = 'button', ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: BtnSize; icon?: ReactNode; busy?: boolean }) {
  return (
    <button type={type} disabled={disabled || busy} className={`btn-press inline-flex items-center justify-center gap-1.5 disabled:opacity-45 ${BTN_VARIANT[variant]} ${BTN_SIZE[size]} ${className}`} {...rest}>
      {icon}
      {children}
    </button>
  );
}

export interface TabItem<T extends string> {
  id: T;
  label: ReactNode;
  icon?: ComponentType<{ className?: string }>;
  badge?: ReactNode;
  badgeTestId?: string;
}

const TAB_STYLES = {
  underline: {
    wrap: 'flex flex-wrap items-center gap-6 hairline-b text-[13px]',
    on: 'pb-3 -mb-px transition-colors border-b-2 border-[var(--accent-primary)] text-[var(--text-primary)] font-semibold',
    off: 'pb-3 -mb-px transition-colors text-[var(--text-muted)] hover:text-[var(--text-primary)]',
  },
  pills: {
    wrap: 'flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] pb-2.5',
    on: 'px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 bg-[var(--bg-surface)] border border-[var(--border-strong)] text-[var(--text-primary)] shadow-xs',
    off: 'px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]',
  },
  segment: {
    wrap: 'inline-flex items-center p-0.5 rounded-lg subtle-band border border-[var(--border-hairline)] text-xs',
    on: 'btn-press inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] transition-colors bg-[var(--bg-solid)] text-[var(--text-primary)] font-semibold shadow-xs',
    off: 'btn-press inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] transition-colors text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
  },
  compact: {
    wrap: 'flex items-center gap-1',
    on: 'btn-press inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium bg-[var(--bg-active)] text-[var(--text-primary)]',
    off: 'btn-press inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
  },
} as const;

export function TabBar<T extends string>({ items, value, onChange, ariaLabel, variant = 'pills', dataAttr }: { items: readonly TabItem<T>[]; value: T; onChange: (id: T) => void; ariaLabel: string; variant?: keyof typeof TAB_STYLES; dataAttr?: string }) {
  const st = TAB_STYLES[variant];
  return (
    <div className={st.wrap} role="tablist" aria-label={ariaLabel}>
      {items.map((item) => {
        const active = value === item.id;
        const Icon = item.icon;
        return (
          <button key={item.id} type="button" role="tab" aria-selected={active} onClick={() => onChange(item.id)} className={active ? st.on : st.off} {...(dataAttr ? { [dataAttr]: item.id } : {})}>
            {Icon && <Icon className="w-3.5 h-3.5 shrink-0" />}
            <span>{item.label}</span>
            {item.badge !== undefined && <span className="font-mono text-[10px] px-1 rounded bg-[var(--bg-subtle)] text-[var(--text-muted)]" data-testid={item.badgeTestId}>{item.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function ModalShell({ open, onClose, ariaLabel, role = 'dialog', maxWidth = 'max-w-lg', alignTop = false, busy = false, children }: { open: boolean; onClose: () => void; ariaLabel: string; role?: 'dialog' | 'alertdialog'; maxWidth?: string; alignTop?: boolean; busy?: boolean; children: ReactNode }) {
  useEscapeKey(open, () => {
    if (!busy) onClose();
  });
  if (!open) return null;
  return (
    <div className={`fixed inset-0 z-50 flex justify-center px-4 bg-black/45 backdrop-blur-[2px] ${alignTop ? 'items-start pt-[14vh]' : 'items-center p-4'}`} onClick={() => !busy && onClose()}>
      <div role={role} aria-modal="true" aria-label={ariaLabel} onClick={(e) => e.stopPropagation()} className={`paper-card rounded-2xl w-full ${maxWidth} overflow-hidden`} style={{ boxShadow: 'var(--shadow-modal)' }}>
        {children}
      </div>
    </div>
  );
}

export function KeyValueGrid({ items, cols = 3 }: { items: Array<{ label: ReactNode; value: ReactNode; testId?: string }>; cols?: 2 | 3 | 4 }) {
  const colCls = cols === 4 ? 'grid-cols-2 sm:grid-cols-4' : cols === 2 ? 'grid-cols-2' : 'grid-cols-3';
  return (
    <div className={`grid ${colCls} gap-1.5 font-mono text-[10px]`}>
      {items.map((item, idx) => (
        <div key={idx} className="p-2 rounded bg-[var(--bg-subtle)]">
          <div className="text-[var(--text-muted)]">{item.label}</div>
          <div className="text-[12px] font-semibold text-[var(--text-primary)] tabular-nums" data-testid={item.testId}>{item.value}</div>
        </div>
      ))}
    </div>
  );
}

export function FilterBar<T extends string>({ query, onQueryChange, placeholder, searchIcon, filters, activeFilter, onFilterChange }: { query: string; onQueryChange: (v: string) => void; placeholder: string; searchIcon: ReactNode; filters?: ReadonlyArray<{ id: T; label: string }>; activeFilter?: T; onFilterChange?: (id: T) => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2 px-3 py-2 rounded-xl paper-card min-w-[240px] flex-1 max-w-sm">
        {searchIcon}
        <input value={query} onChange={(e) => onQueryChange(e.target.value)} placeholder={placeholder} className="bg-transparent outline-none text-[13px] w-full" />
      </div>
      {filters && onFilterChange && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {filters.map((f) => (
            <button key={f.id} type="button" onClick={() => onFilterChange(f.id)} className={`btn-press px-3 py-1.5 rounded-md transition-colors ${activeFilter === f.id ? 'accent-btn font-medium' : 'ghost-btn'}`}>
              {f.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function DataTable({ headers, empty, isEmpty, tableClass = 'text-[13px]', children }: { headers: Array<{ label: ReactNode; className?: string }>; empty: ReactNode; isEmpty: boolean; tableClass?: string; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className={`w-full text-left border-collapse ${tableClass}`}>
        <thead>
          <tr className="hairline-b subtle-band text-xs text-[var(--text-muted)]">
            {headers.map((h, i) => (
              <th key={i} className={`py-2.5 font-medium ${h.className || 'px-3'}`}>{h.label}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border-hairline)]">
          {isEmpty ? <tr><td colSpan={headers.length} className="py-8 text-center text-xs text-[var(--text-muted)]">{empty}</td></tr> : children}
        </tbody>
      </table>
    </div>
  );
}

export function Field({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-[var(--text-secondary)] font-medium">{label}</span>
      {children}
    </label>
  );
}

export function CollapsibleSection({ open, onToggle, icon, title, count, children }: { open: boolean; onToggle: () => void; icon: ReactNode; title: ReactNode; count?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <button type="button" aria-expanded={open} onClick={onToggle} className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">
        <span className="inline-flex items-center gap-1.5">
          {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          {icon}
          <span>{title}</span>
        </span>
        {count !== undefined && <span className="font-mono text-[10px]">{count}</span>}
      </button>
      {open && <div className="pb-1.5">{children}</div>}
    </section>
  );
}

export function SelectableRow({ active = false, onSelect, className = '', children, ...rest }: HTMLAttributes<HTMLDivElement> & { active?: boolean; onSelect?: () => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && onSelect) {
          e.preventDefault();
          onSelect();
        }
      }}
      className={`cursor-pointer transition-colors border-l-2 ${active ? 'border-l-[var(--sky-accent)] bg-[var(--bg-active)]' : 'border-l-transparent hover:bg-[var(--bg-hover)]'} ${className}`}
      {...rest}
    >
      {children}
    </div>
  );
}

export const INPUT_CLS = 'w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-[var(--text-primary)]';
