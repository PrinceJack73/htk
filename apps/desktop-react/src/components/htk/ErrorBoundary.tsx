import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  label?: string;
}

interface State {
  error: Error | null;
}

/** Keeps a failing panel from blanking the whole shell. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('HTK UI panel failed', this.props.label, error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-[var(--htk-canvas)] p-8 text-center">
        <div className="text-[14px] font-semibold text-[var(--htk-text-primary)]">
          {this.props.label || 'This panel'} hit an unexpected error
        </div>
        <pre className="htk-data max-h-48 max-w-[620px] overflow-auto whitespace-pre-wrap rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[var(--htk-surface)] p-3 text-left text-[11px] text-[var(--htk-danger)]">
          {this.state.error.message}
        </pre>
        <button
          type="button"
          onClick={() => this.setState({ error: null })}
          className="h-7 rounded-md border border-[var(--htk-border-strong)] px-3 text-[12px] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]"
        >
          Try again
        </button>
      </div>
    );
  }
}
