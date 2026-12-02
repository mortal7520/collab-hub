// Zero-JS-overhead slide-over drawer using native CSS transitions (replaces ~130 KiB motion/react).
import { useEffect } from 'react';
import { X } from 'lucide-react';

interface DetailDrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
}

export function DetailDrawer({ open, title, subtitle, onClose, children }: DetailDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end pointer-events-none">
      <div
        onClick={onClose}
        className="fixed inset-0 bg-black/35 backdrop-blur-[1px] pointer-events-auto transition-opacity duration-150"
      />
      <aside
        role="dialog"
        aria-label={title}
        className="relative z-10 w-full max-w-[520px] h-full bg-[var(--bg-surface)] hairline-l flex flex-col pointer-events-auto transition-transform duration-200 ease-out"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        <header className="px-6 py-4 hairline-b flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h3 className="text-[15px] font-semibold text-[var(--text-primary)] truncate">{title}</h3>
            {subtitle && <p className="text-xs text-[var(--text-muted)] mt-0.5 truncate font-mono">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawer"
            className="btn-press p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="w-4 h-4" />
          </button>
        </header>
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {children}
        </div>
      </aside>
    </div>
  );
}
