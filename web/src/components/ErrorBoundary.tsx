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
        <div className="surface-panel rounded-lg p-4 text-xs text-[var(--status-err)]">
          <div className="font-semibold mb-1">{this.props.fallbackLabel || 'Panel render failed'}</div>
          <div className="font-mono text-[var(--text-secondary)] break-all">{this.state.error.message}</div>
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
      className="surface-panel rounded-lg w-full animate-pulse flex items-center justify-center text-xs text-[var(--text-muted)]"
    >
      Loading visualization engine...
    </div>
  );
}
