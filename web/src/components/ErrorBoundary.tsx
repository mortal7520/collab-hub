import React from 'react';
import { Lang, tr } from '../lib/i18n';

function resolveFallbackLang(lang?: Lang): Lang {
  if (lang === 'en' || lang === 'zh') return lang;
  if (typeof document !== 'undefined') {
    return document.documentElement.lang?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }
  return 'en';
}

interface Props {
  fallbackLabel?: string;
  lang?: Lang;
  children: React.ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  render() {
    if (this.state.error) {
      const activeLang = resolveFallbackLang(this.props.lang);
      return (
        <div className="paper-card rounded-2xl p-5 text-[13px] text-[var(--status-err)]">
          <div className="font-semibold mb-1">
            {this.props.fallbackLabel || tr(activeLang, 'Module load failed', '模块加载失败')}
          </div>
          <div className="font-mono text-xs text-[var(--text-secondary)] break-all">{this.state.error.message}</div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function PanelSkeleton({ height = '240px', lang }: { height?: string; lang?: Lang }) {
  const activeLang = resolveFallbackLang(lang);
  return (
    <div
      style={{ height }}
      className="subtle-band rounded-2xl w-full animate-pulse flex items-center justify-center text-xs text-[var(--text-muted)]"
    >
      {tr(activeLang, 'Preparing view...', '正在准备画布...')}
    </div>
  );
}
