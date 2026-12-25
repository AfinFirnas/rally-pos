import React, { Suspense } from 'react';
import { RotateCw } from 'lucide-react';
import { ViewLoadError } from '../lib/lazyView';

interface ViewBoundaryProps {
  /** Shown while the view downloads. */
  fallback?: React.ReactNode;
  /** Changing it (another page or tab) clears a failed download. */
  resetKey?: string;
  children: React.ReactNode;
}

interface ViewBoundaryState {
  error: unknown;
}

const LoadingView: React.FC = () => (
  <div role="status" className="flex min-h-[60vh] items-center justify-center text-sm text-ink-muted">
    Loading...
  </div>
);

/** Around lazily loaded views: a placeholder while they download, a way out when they can't. */
export class ViewBoundary extends React.Component<ViewBoundaryProps, ViewBoundaryState> {
  state: ViewBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ViewBoundaryState {
    return { error };
  }

  componentDidUpdate(prev: ViewBoundaryProps): void {
    if (this.state.error !== null && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render(): React.ReactNode {
    const { error } = this.state;
    // Only downloads are handled here; a crash inside a view stays a crash.
    if (error !== null && !(error instanceof ViewLoadError)) throw error;
    if (error !== null) {
      return (
        <div role="alert" className="mx-auto max-w-md px-4 py-12 text-center">
          <p className="text-base font-semibold text-ink">This page could not be loaded</p>
          <p className="mt-1 text-sm text-ink-muted">Check your internet connection, then reload.</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="tm-btn-primary mt-4 min-h-[44px] px-4 text-sm"
          >
            <RotateCw className="h-4 w-4" aria-hidden="true" />
            Reload
          </button>
        </div>
      );
    }
    return <Suspense fallback={this.props.fallback ?? <LoadingView />}>{this.props.children}</Suspense>;
  }
}
