import React from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { Calendar, Images, QrCode, Shield, ShoppingBag, Store } from 'lucide-react';
import { useAppActions, useSession } from '../../context/AppContext';
import { AccountMenu } from '../../features/identity/components/AccountMenu';
import { isMerchant } from '../../features/identity/roles';
import { ThemeToggle } from '../../features/landing/components/ThemeToggle';
import { LANDING_PATH } from '../../features/landing/landingRoutes';
import { InstallAppButton, InstallPwaBanner } from '../InstallPwaBanner';
import { OfflineSyncBadge } from '../OfflineSyncBadge';

const navLinkClass = ({ isActive }: { isActive: boolean }) =>
  `relative inline-flex h-[52px] shrink-0 items-center gap-1.5 whitespace-nowrap px-3 text-sm font-medium transition ${
    isActive
      ? "text-ink after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-brand after:content-['']"
      : 'text-ink-muted hover:text-ink'
  }`;

const mobileNavLinkClass = ({ isActive }: { isActive: boolean }) =>
  `relative flex min-h-[40px] flex-1 items-center justify-center whitespace-nowrap text-xs font-semibold transition ${
    isActive
      ? "text-ink after:absolute after:inset-x-3 after:bottom-0 after:h-0.5 after:rounded-full after:bg-brand after:content-['']"
      : 'text-ink-muted hover:text-ink'
  }`;

const OrganizerSegment: React.FC = () => (
  <span
    className="tm-seg-btn tm-seg-btn-active min-h-[30px] cursor-default px-2 sm:px-2.5"
    aria-current="page"
    title="Organizer console"
  >
    <Shield className="h-3.5 w-3.5" aria-hidden="true" />
    <span className="hidden sm:inline">Organizer</span>
    <span className="sr-only sm:hidden">Organizer</span>
  </span>
);

export const AppShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { currentUser, activeViewMode, activeEventId, isDemoMode } = useSession();
  const { switchViewMode } = useAppActions();
  const location = useLocation();
  const navigate = useNavigate();

  const isOnAuthPage = location.pathname.startsWith('/auth');
  const isOnLanding = location.pathname === LANDING_PATH;
  const isOnAdmin = location.pathname.startsWith('/admin');

  const handleModeToggle = async (targetMode: 'buyer' | 'merchant') => {
    try {
      await switchViewMode(targetMode);
      if (isOnAdmin) navigate(activeEventId ? `/event/${activeEventId}` : '/events');
    } catch {
      // Only shown when user has unlocked a booth
    }
  };

  if (isOnLanding) {
    return (
      <div className="flex min-h-screen flex-col text-ink">
        <InstallPwaBanner />
        {children}
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col text-ink">
      <InstallPwaBanner />

      <header className="sky-chrome relative z-40 border-b border-line md:sticky md:top-0">
        <div className="mx-auto flex h-[52px] max-w-7xl items-center justify-between gap-3 px-4">
          <div className="flex min-w-0 items-center gap-4">
            <Link
              to={currentUser ? '/events' : LANDING_PATH}
              className="flex shrink-0 items-center gap-2 whitespace-nowrap text-ink"
            >
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-brand">
                <QrCode className="h-4 w-4 text-on-brand" />
              </div>
              <span className="text-base font-semibold tracking-tight">RallyPOS</span>
              {isDemoMode && (
                <span className="rounded-md border border-line bg-raised px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                  Demo
                </span>
              )}
            </Link>

            {currentUser && (
              <nav className="hidden items-center md:flex" aria-label="Main">
                <NavLink to="/events" className={navLinkClass}>
                  <Calendar className="h-4 w-4" />
                  Events
                </NavLink>
                {activeEventId && (
                  <NavLink to={`/event/${activeEventId}`} className={navLinkClass}>
                    <QrCode className="h-4 w-4" />
                    Event Hub
                  </NavLink>
                )}
                <NavLink to="/collection" className={navLinkClass}>
                  <Images className="h-4 w-4" />
                  My Collection
                </NavLink>
              </nav>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            <OfflineSyncBadge />
            {!currentUser && <InstallAppButton />}
            {!currentUser && <ThemeToggle />}

            {currentUser ? (
              <>
                {isMerchant(currentUser) ? (
                  <div
                    className="tm-seg shrink-0 whitespace-nowrap"
                    role="group"
                    aria-label="Visitor or Tenant mode"
                  >
                    <button
                      type="button"
                      aria-pressed={!isOnAdmin && activeViewMode === 'buyer'}
                      onClick={() => void handleModeToggle('buyer')}
                      aria-label="Visitor view"
                      title="Visitor view"
                      className={`tm-seg-btn min-h-[30px] px-2 sm:px-2.5 ${
                        !isOnAdmin && activeViewMode === 'buyer' ? 'tm-seg-btn-active' : ''
                      }`}
                    >
                      <ShoppingBag className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">Visitor</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={!isOnAdmin && activeViewMode === 'merchant'}
                      onClick={() => void handleModeToggle('merchant')}
                      aria-label="Tenant view"
                      title="Tenant view"
                      className={`tm-seg-btn min-h-[30px] px-2 sm:px-2.5 ${
                        !isOnAdmin && activeViewMode === 'merchant' ? 'tm-seg-btn-active' : ''
                      }`}
                    >
                      <Store className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">Tenant</span>
                    </button>
                    {isOnAdmin && <OrganizerSegment />}
                  </div>
                ) : (
                  isOnAdmin && (
                    <div className="tm-seg shrink-0 whitespace-nowrap">
                      <OrganizerSegment />
                    </div>
                  )
                )}

                <AccountMenu />
              </>
            ) : (
              !isOnAuthPage && (
                <Link
                  to="/auth"
                  className="tm-btn-primary min-h-[34px] shrink-0 whitespace-nowrap px-3.5 py-1.5 text-xs"
                >
                  Sign In
                </Link>
              )
            )}
          </div>
        </div>

        {currentUser && (
          <nav className="flex items-center border-t border-line px-3 md:hidden" aria-label="Main">
            <NavLink to="/events" className={mobileNavLinkClass}>
              Events
            </NavLink>
            {activeEventId && (
              <NavLink to={`/event/${activeEventId}`} className={mobileNavLinkClass}>
                Event Hub
              </NavLink>
            )}
            <NavLink to="/collection" className={mobileNavLinkClass}>
              My Collection
            </NavLink>
          </nav>
        )}
      </header>

      <main className="flex-1">{children}</main>
    </div>
  );
};