import React from 'react';
import { AlertTriangle, RefreshCw, WifiOff } from 'lucide-react';
import { useAppActions, useSession } from '../context/AppContext';
import { useOfflineStatus } from '../features/sales/useOfflineStatus';

// ============================================================================
// OFFLINE SYNC STATUS INDICATOR (app navbar + Phase 16 landing navbar)
// ============================================================================

interface OfflineSyncBadgeProps {
  /** Landing navbar: idle / syncing as a bordered pill, and only icon + number for waiting sales below `labelFrom`. */
  pill?: boolean;
  /** Breakpoint from which the "Synced" / "Syncing" text shows (dot / icon only below). */
  labelFrom?: 'sm' | 'lg';
}

export const OfflineSyncBadge: React.FC<OfflineSyncBadgeProps> = ({ pill = false, labelFrom = 'sm' }) => {
  const offlineStatus = useOfflineStatus();
  const { triggerManualSync } = useAppActions();
  const { currentUser } = useSession();
  const { badgeState } = offlineStatus;

  // Signed out there is nothing to sync, so all is well goes without saying.
  // Sales still waiting on this device are worth a word, also at the login page.
  if (!currentUser && offlineStatus.pendingCount + offlineStatus.failedCount === 0) return null;

  // Full class strings so Tailwind's scanner keeps both variants.
  const label = labelFrom === 'lg' ? 'hidden lg:inline' : 'hidden sm:inline';
  const srLabel = labelFrom === 'lg' ? 'sr-only lg:hidden' : 'sr-only sm:hidden';
  const alertWords = pill ? (labelFrom === 'lg' ? 'max-lg:sr-only' : 'max-sm:sr-only') : undefined;
  const quiet = pill
    ? `landing-nav-control inline-flex min-h-[28px] items-center gap-1.5 rounded-full border border-line bg-surface/70 px-2 text-xs font-medium text-ink-muted whitespace-nowrap shrink-0 ${
        labelFrom === 'lg' ? 'lg:px-2.5' : 'sm:px-2.5'
      }`
    : 'inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted whitespace-nowrap shrink-0';

  if (badgeState === 'syncing') {
    return (
      <span className={quiet}>
        {/* In the pill as wide as the idle dot, so the header does not shift on every sync. */}
        <RefreshCw className={`h-3.5 w-3.5 animate-spin ${pill ? 'max-sm:-mx-[3px]' : ''}`} />
        <span className={label}>Syncing</span>
      </span>
    );
  }

  if (badgeState === 'error') {
    return (
      <button
        type="button"
        onClick={() => void triggerManualSync()}
        className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-danger/40 bg-danger/10 px-2.5 py-1 text-xs font-medium text-ink transition hover:bg-danger/20 whitespace-nowrap shrink-0"
        title="Tap to retry offline sync"
      >
        <AlertTriangle className="h-3.5 w-3.5 text-danger" />
        <span className="tabular-nums">
          {offlineStatus.failedCount}
          <span className={alertWords}> Sync Error</span>
        </span>
      </button>
    );
  }

  if (badgeState === 'offline_queued') {
    return (
      <button
        type="button"
        onClick={() => void triggerManualSync()}
        className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-line-strong bg-raised px-2.5 py-1 text-xs font-medium text-ink transition hover:border-ink-dim whitespace-nowrap shrink-0"
        title="Saved offline and waiting to sync"
      >
        <WifiOff className="h-3.5 w-3.5 text-ink-muted" />
        <span className="tabular-nums">
          <span className={alertWords}>Offline · </span>
          {offlineStatus.pendingCount}
          <span className={alertWords}> queued</span>
        </span>
      </button>
    );
  }

  return (
    <span className={quiet} title="All sales are synced">
      <span className="h-2 w-2 rounded-full bg-money" aria-hidden="true" />
      <span className={label}>Synced</span>
      <span className={srLabel}>Synced</span>
    </span>
  );
};
