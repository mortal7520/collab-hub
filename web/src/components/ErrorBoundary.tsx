import React from 'react';

interface Props {
  fallbackLabel?: string;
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
      return (
        <div className="paper-card rounded-2xl p-5 text-[13px] text-[var(--status-err)]">
          <div className="font-semibold mb-1">{this.props.fallbackLabel || '模块加载失败'}</div>
          <div className="font-mono text-xs text-[var(--text-secondary)] break-all">{this.state.error.message}</div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function PanelSkeleton({ height = '240px' }: { height?: string }) {
  return (
    <div
      style={{ height }}
      className="subtle-band rounded-2xl w-full animate-pulse flex items-center justify-center text-xs text-[var(--text-muted)]"
    >
      正在准备画布...
    </div>
  );
}
