import { useEffect } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Lang, tr } from '../lib/i18n';

interface ConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  lang?: Lang;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmModal({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  lang,
  danger = true,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const resolvedLang: Lang =
    lang || (typeof document !== 'undefined' && document.documentElement.lang?.toLowerCase().startsWith('zh') ? 'zh' : 'en');
  const resolvedCancelLabel = cancelLabel ?? tr(resolvedLang, 'Cancel', '取消');
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-[2px]">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="paper-card rounded-2xl max-w-md w-full p-6 space-y-5"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        <div className="flex items-start gap-3.5">
          <div className={`p-2.5 rounded-xl shrink-0 ${danger ? 'bg-[var(--status-err-bg)] text-[var(--status-err)]' : 'bg-[var(--status-warn-bg)] text-[var(--status-warn)]'}`}>
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">{title}</h3>
            <p className="text-[13px] text-[var(--text-secondary)] mt-1.5 leading-relaxed">{description}</p>
          </div>
        </div>
        <div className="flex justify-end gap-2.5 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="btn-press px-4 py-2 rounded-lg text-[13px] font-medium ghost-btn"
          >
            {resolvedCancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`btn-press px-4 py-2 rounded-lg text-[13px] font-medium ${
              danger
                ? 'bg-[var(--status-err)] text-white hover:opacity-90'
                : 'accent-btn'
            }`}
          >
            {busy ? '...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
