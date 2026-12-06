import { AlertTriangle } from 'lucide-react';
import { ActionButton, ModalShell } from './ui';
import { type Lang, tr } from '../lib/i18n';

export function ConfirmModal({ open, title, description, confirmLabel, cancelLabel, lang, danger = true, busy = false, onConfirm, onCancel }: {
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
}) {
  const resolvedLang: Lang = lang || (typeof document !== 'undefined' && document.documentElement.lang?.toLowerCase().startsWith('zh') ? 'zh' : 'en');
  return (
    <ModalShell open={open} onClose={onCancel} ariaLabel={title} role="alertdialog" maxWidth="max-w-md" busy={busy}>
      <div className="p-6 space-y-5">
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
          <ActionButton variant="ghost" size="md" disabled={busy} onClick={onCancel}>{cancelLabel ?? tr(resolvedLang, 'Cancel', '取消')}</ActionButton>
          <ActionButton variant={danger ? 'danger' : 'accent'} size="md" busy={busy} onClick={onConfirm}>{busy ? '...' : confirmLabel}</ActionButton>
        </div>
      </div>
    </ModalShell>
  );
}
