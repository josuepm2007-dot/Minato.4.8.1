import React from 'react';
import { apiFetch } from '../utils/http';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'Error inesperado en la aplicación.',
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    try {
      const compStack = (info?.componentStack || '').trim();
      const jsStack = (error?.stack || '').trim();
      const combinedStack = compStack
        ? `ComponentStack:\n${compStack}\n\nErrorStack:\n${jsStack}`
        : jsStack;
      apiFetch('/api/intelligence/client-error', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          component: 'ui:ErrorBoundary',
          operation: 'react_render',
          message: error?.message || 'React ErrorBoundary triggered',
          stack: combinedStack.slice(0, 4000),
          url: typeof window !== 'undefined' ? window.location.pathname : '',
        }),
      }).catch(() => {});
    } catch {
      // non-blocking telemetry
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-[#090c14] p-6 text-slate-100">
          <div className="max-w-md space-y-4 rounded-xl border border-rose-500/35 bg-[#0e131f] p-6">
            <h1 className="text-[16px] font-semibold text-rose-300">
              Ocurrió un error en MINATO Beta
            </h1>
            <p className="break-words font-mono text-[12px] text-slate-300">
              {this.state.message}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false, message: '' })}
                className="btn-base btn-primary"
              >
                Reintentar vista
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="btn-base"
              >
                Recargar aplicación
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
