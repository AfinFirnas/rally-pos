import React, { useEffect, useMemo, useState } from 'react';
import { CreditCard, Gift, Lock, LockOpen, Receipt, RefreshCw } from 'lucide-react';
import { OfflineSyncBadge } from '../../../components/OfflineSyncBadge';
import { ViewBoundary } from '../../../components/ViewBoundary';
import { WorkspaceBottomTabs, WorkspaceTopTabs, type WorkspaceTab } from '../../../components/WorkspaceTabs';
import { useApp } from '../../../context/AppContext';
import { findBoothById, findUserBooth } from '../../../lib/booths';
import { preloadWhenIdle } from '../../../lib/lazyView';
import { loadQrScanner } from '../../../lib/qrScanner';
import { useEventLiveRefresh } from '../../../lib/useEventLiveRefresh';
import { isRemoteApiConfigured } from '../../../services/api/http';
import { MerchantPosTerminal } from '../../sales/components/MerchantPosTerminal';
import type { CashierLock } from '../cashierLock';
import { CashierPerksPanel } from '../components/CashierPerksPanel';
import { UnlockCashierModal } from '../components/UnlockCashierModal';

type CashierTab = 'pos' | 'orders' | 'perks';

const TABS: ReadonlyArray<WorkspaceTab<CashierTab>> = [
  { id: 'pos', label: 'POS', shortLabel: 'POS', Icon: CreditCard },
  { id: 'orders', label: 'Orders', shortLabel: 'Orders', Icon: Receipt },
  { id: 'perks', label: 'Perks', shortLabel: 'Perks', Icon: Gift },
];
const TABS_LABEL = 'Cashier sections';

/** Phase 25: all a device in Cashier Mode shows, without the app's own navigation. */
export const CashierWorkspacePage: React.FC<{ lock: CashierLock }> = ({ lock }) => {
  const { currentUser, dataset, isDemoMode, isLoading, refreshDataset, unlockCashierMode, updateDataset } = useApp();
  const [tab, setTab] = useState<CashierTab>('pos');
  const [unlocking, setUnlocking] = useState(false);
  const refreshToken = useEventLiveRefresh(lock.event_id, Boolean(currentUser) && !isDemoMode);
  useEffect(() => preloadWhenIdle([loadQrScanner]), []);

  const event = dataset.events.find((e) => e.id === lock.event_id) ?? null;
  const { tenants, tenant_events: tenantEvents } = dataset;
  const booth = useMemo(() => {
    const source = { tenants, tenant_events: tenantEvents };
    if (lock.booth_id) return findBoothById(source, lock.booth_id);
    return currentUser ? findUserBooth(source, lock.event_id, currentUser.id) : null;
  }, [tenants, tenantEvents, lock.booth_id, lock.event_id, currentUser]);
  const boothName = lock.brand_name || booth?.brand_name || '';

  return (
    <div className="flex min-h-screen flex-col pb-24 text-ink md:pb-4">
      <header className="sky-chrome sticky top-0 z-40 border-b border-line">
        <div className="mx-auto flex h-14 max-w-7xl items-center gap-3 px-4">
          <h1 className="flex min-w-0 flex-1 items-center gap-2 text-sm font-semibold md:flex-none">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand text-on-brand">
              <Lock className="h-4 w-4" aria-hidden="true" />
            </span>
            {/* One line, or on phones the booth name under it: cut off, it would name no booth. */}
            <span className="min-w-0 leading-tight sm:truncate md:max-w-[22rem]">
              Cashier Mode
              {boothName && (
                <>
                  <span className="hidden sm:inline"> &middot; </span>
                  <span className="block truncate text-xs font-medium text-ink-muted sm:inline sm:text-sm sm:font-semibold sm:text-ink">
                    {boothName}
                  </span>
                </>
              )}
            </span>
          </h1>
          <WorkspaceTopTabs
            className="hidden min-w-0 flex-1 items-center justify-center md:flex"
            tabs={TABS}
            active={tab}
            onSelect={setTab}
            label={TABS_LABEL}
          />
          <div className="flex shrink-0 items-center gap-2.5">
            <OfflineSyncBadge labelFrom="lg" />
            <button
              type="button"
              onClick={() => setUnlocking(true)}
              className="tm-btn-secondary min-h-[38px] gap-1.5 whitespace-nowrap px-3 text-xs"
            >
              <LockOpen className="h-3.5 w-3.5" aria-hidden="true" />
              Unlock
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 pt-3">
        {event && booth ? (
          <ViewBoundary resetKey={tab}>
            {/* Mounted under every tab, so a cart is not lost to a look at the perks. */}
            <div className={tab === 'perks' ? 'hidden' : undefined}>
              <MerchantPosTerminal
                event={event}
                booth={booth}
                dataset={dataset}
                onDatasetChange={updateDataset}
                cashierView={tab === 'pos' ? 'pos' : 'orders'}
              />
            </div>
            {tab === 'perks' && <CashierPerksPanel booth={booth} refreshToken={refreshToken} />}
          </ViewBoundary>
        ) : isLoading ? (
          <p role="status" className="py-24 text-center text-sm text-ink-muted">
            Loading your booth...
          </p>
        ) : (
          <BoothUnavailable onRetry={refreshDataset} />
        )}
      </main>

      <WorkspaceBottomTabs tabs={TABS} active={tab} onSelect={setTab} label={TABS_LABEL} />
      <UnlockCashierModal
        isOpen={unlocking}
        onClose={() => setUnlocking(false)}
        onUnlock={unlockCashierMode}
        hasPassword={currentUser?.has_password !== false}
        // Not `isDemoMode`: that is also true while a live server cannot be reached.
        isDemoMode={!isRemoteApiConfigured}
      />
    </div>
  );
};

const BoothUnavailable: React.FC<{ onRetry: () => Promise<void> }> = ({ onRetry }) => {
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    await onRetry().catch(() => undefined);
    setBusy(false);
  };
  return (
    <div className="mx-auto max-w-sm rounded-2xl border border-line bg-surface p-6 text-center">
      <p className="text-sm font-semibold text-ink">Your booth could not be loaded</p>
      <p className="mt-1 text-xs text-ink-muted">Check the connection and try again. This device stays locked.</p>
      <button
        type="button"
        disabled={busy}
        onClick={() => void retry()}
        className="tm-btn-primary tm-disabled mt-4 min-h-[44px] gap-2 px-5 text-xs"
      >
        <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} aria-hidden="true" />
        Try again
      </button>
    </div>
  );
};
