import React, { Suspense, type ReactNode } from 'react';
import { type Lang, tr } from '../lib/i18n';

function resolveLang(lang?: Lang): Lang {
  if (lang === 'en' || lang === 'zh') return lang;
  return typeof document !== 'undefined' && document.documentElement.lang?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export class ErrorBoundary extends React.Component<{ fallbackLabel?: string; lang?: Lang; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      const activeLang = resolveLang(this.props.lang);
      return (
        <div className="paper-card rounded-2xl p-5 text-[13px] text-[var(--status-err)]">
          <div className="font-semibold mb-1">{this.props.fallbackLabel || tr(activeLang, 'Module load failed', '模块加载失败')}</div>
          <div className="font-mono text-xs text-[var(--text-secondary)] break-all">{this.state.error.message}</div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function PanelSkeleton({ height = '240px', lang }: { height?: string; lang?: Lang }) {
  return (
    <div style={{ height }} className="subtle-band rounded-2xl w-full animate-pulse flex items-center justify-center text-xs text-[var(--text-muted)]">
      {tr(resolveLang(lang), 'Preparing view...', '正在准备画布...')}
    </div>
  );
}

export function LazyPane({ lang, label, height = '260px', children }: { lang?: Lang; label: string; height?: string; children: ReactNode }) {
  return (
    <ErrorBoundary lang={lang} fallbackLabel={label}>
      <Suspense fallback={<PanelSkeleton height={height} lang={lang} />}>{children}</Suspense>
    </ErrorBoundary>
  );
}
