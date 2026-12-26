import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  BookOpen,
  ChevronDown,
  Download,
  Images,
  LogOut,
  Settings,
  Shield,
  Store,
  UserRound,
} from 'lucide-react';
import { useAppActions, useSession } from '../../../context/AppContext';
import { isMerchant, isOrganizer } from '../roles';
import { usePwaInstall } from '../../../components/InstallPwaBanner';
import { UserAvatar } from '../../../components/UserAvatar';
import { ViewBoundary } from '../../../components/ViewBoundary';
import { lazyView } from '../../../lib/lazyView';

const BecomeMerchantModal = lazyView(() =>
  import('../../sales/components/BecomeMerchantModal').then((m) => m.BecomeMerchantModal)
);
const RallyGuideModal = lazyView(() =>
  import('../../../components/RallyGuideModal').then((m) => m.RallyGuideModal)
);
const SettingsModal = lazyView(() => import('./SettingsModal').then((m) => m.SettingsModal));

type DialogId = 'merchant' | 'settings' | 'guide' | null;

const itemClass = (active = false) =>
  `flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition focus:outline-none ${
    active
      ? 'bg-raised text-ink'
      : 'text-ink-muted hover:bg-raised hover:text-ink focus-visible:bg-raised focus-visible:text-ink'
  }`;

interface AccountNavigationProps {
  pathname: string;
  merchant: boolean;
  organizer: boolean;
  onOpen: (path: string) => void;
  onRegisterTenant: () => void;
}

/** The menu's links to the account's own pages. */
export const AccountNavigation: React.FC<AccountNavigationProps> = ({
  pathname,
  merchant,
  organizer,
  onOpen,
  onRegisterTenant,
}) => {
  const isOnProfile = pathname.startsWith('/profile');
  const isOnCollection = pathname.startsWith('/collection');
  const isOnAdmin = pathname.startsWith('/admin');
  return (
    <div className="border-t border-line p-1.5" role="group" aria-label="Navigation">
      <button
        type="button"
        role="menuitem"
        aria-current={isOnProfile ? 'page' : undefined}
        onClick={() => onOpen('/profile')}
        className={itemClass(isOnProfile)}
      >
        <UserRound className="h-4 w-4 shrink-0" />
        <span className="flex-1">Profile</span>
        {isOnProfile && <span className="h-1.5 w-1.5 rounded-full bg-brand" aria-hidden="true" />}
      </button>

      <button
        type="button"
        role="menuitem"
        aria-current={isOnCollection ? 'page' : undefined}
        onClick={() => onOpen('/collection')}
        className={itemClass(isOnCollection)}
      >
        <Images className="h-4 w-4 shrink-0" />
        <span className="flex-1">My Collection</span>
        {isOnCollection && <span className="h-1.5 w-1.5 rounded-full bg-brand" aria-hidden="true" />}
      </button>

      {!merchant && (
        <button
          type="button"
          role="menuitem"
          onClick={onRegisterTenant}
          className={itemClass()}
        >
          <Store className="h-4 w-4 shrink-0" />
          Register as Tenant
        </button>
      )}

      {organizer && (
        <button
          type="button"
          role="menuitem"
          aria-current={isOnAdmin ? 'page' : undefined}
          onClick={() => onOpen('/admin')}
          className={itemClass(isOnAdmin)}
        >
          <Shield className="h-4 w-4 shrink-0" />
          <span className="flex-1">Organizer Console</span>
          {isOnAdmin && <span className="h-1.5 w-1.5 rounded-full bg-brand" aria-hidden="true" />}
        </button>
      )}
    </div>
  );
};

/**
 * Top-right account trigger (avatar + chevron) and its popover menu: account
 * navigation, device preferences / help, and Sign Out. Buyer | Booth switching
 * stays on the navbar pill right next to it.
 */
export const AccountMenu: React.FC = () => {
  const { currentUser, userTenants } = useSession();
  const { logout } = useAppActions();
  const navigate = useNavigate();
  const location = useLocation();
  const { canNativeInstall, isInstalled, isIosSafari, promptInstall } = usePwaInstall();

  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogId>(null);
  const [installTip, setInstallTip] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const isOnProfile = location.pathname.startsWith('/profile');

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  // Outside click and Esc close the menu.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close(true);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, close]);

  // Move focus into the menu when it opens; reset the install tip when it closes.
  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    else setInstallTip(null);
  }, [open]);

  // Any route change closes it.
  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);

  if (!currentUser) return null;

  const merchant = isMerchant(currentUser);
  const organizer = isOrganizer(currentUser);
  const brandName = merchant ? userTenants[0]?.brand_name ?? null : null;

  const closeDialog = () => {
    setDialog(null);
    // The menu item that opened it is gone; hand focus back to the avatar.
    triggerRef.current?.focus();
  };

  const runAndClose = (action: () => void | Promise<void>) => {
    setOpen(false);
    void action();
  };

  const handleInstall = async () => {
    if (canNativeInstall) {
      setOpen(false);
      await promptInstall();
      return;
    }
    // No native prompt: leave the menu open and explain in one line.
    setInstallTip(
      isInstalled
        ? 'RallyPOS is already installed on this device.'
        : isIosSafari
          ? 'In Safari, tap Share, then Add to Home Screen.'
          : "Use your browser menu's Install app / Add to Home screen option."
    );
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') {
      return;
    }
    e.preventDefault();
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []
    );
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    let next = 0;
    if (e.key === 'ArrowDown') next = (current + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (current - 1 + items.length) % items.length;
    else if (e.key === 'End') next = items.length - 1;
    items[next].focus();
  };

  const pillClass =
    'rounded-full border border-line bg-raised px-2 py-0.5 text-[10px] font-medium leading-4 text-ink-muted';

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="account-menu"
        aria-label={`Account menu for ${currentUser.username}`}
        title={currentUser.username}
        className="group flex min-h-[36px] items-center gap-1 rounded-full py-0.5 pl-0.5 pr-1.5 transition hover:bg-raised"
      >
        <UserAvatar
          name={currentUser.username}
          src={currentUser.avatar_url}
          className={`h-8 w-8 rounded-full border transition ${
            isOnProfile
              ? 'border-brand ring-2 ring-brand/35'
              : 'border-line group-hover:border-line-strong'
          }`}
        />
        <ChevronDown
          className={`h-3 w-3 text-ink-muted transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          id="account-menu"
          ref={menuRef}
          role="menu"
          aria-label="Account"
          onKeyDown={handleMenuKeyDown}
          className="motion-pop absolute right-0 top-full z-50 mt-2 w-64 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-line bg-overlay shadow-2xl shadow-black/50"
        >
          {/* Header (not interactive) */}
          <div className="px-3.5 py-3">
            <div className="flex items-center gap-2.5">
              <UserAvatar
                name={currentUser.username}
                src={currentUser.avatar_url}
                className="h-9 w-9 rounded-full border border-line-strong"
                initialClassName="text-sm"
              />
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-ink">{currentUser.username}</p>
                <p className="truncate text-xs text-ink-muted">{currentUser.email}</p>
              </div>
            </div>
            {brandName && (
              <p className="mt-1 truncate text-[11px] text-ink-dim" title={brandName}>
                Tenant: <span className="text-ink-muted">{brandName}</span>
              </p>
            )}
            <div className="mt-2 flex flex-wrap gap-1.5">
              <span className={pillClass}>Visitor</span>
              {merchant && <span className={pillClass}>Tenant</span>}
              {organizer && <span className={pillClass}>Organizer</span>}
            </div>
          </div>

          <AccountNavigation
            pathname={location.pathname}
            merchant={merchant}
            organizer={organizer}
            onOpen={(path) => runAndClose(() => navigate(path))}
            onRegisterTenant={() => runAndClose(() => setDialog('merchant'))}
          />

          {/* Preferences & utility */}
          <div className="border-t border-line p-1.5" role="group" aria-label="Preferences">
            <button
              type="button"
              role="menuitem"
              aria-haspopup="dialog"
              onClick={() => runAndClose(() => setDialog('settings'))}
              className={itemClass()}
            >
              <Settings className="h-4 w-4 shrink-0" />
              Settings
            </button>
            <button
              type="button"
              role="menuitem"
              aria-haspopup="dialog"
              onClick={() => runAndClose(() => setDialog('guide'))}
              className={itemClass()}
            >
              <BookOpen className="h-4 w-4 shrink-0" />
              Rally Guide &amp; Shortcuts
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleInstall()}
              aria-describedby={installTip ? 'account-menu-install-tip' : undefined}
              className={itemClass()}
            >
              <Download className="h-4 w-4 shrink-0" />
              Install App
            </button>
            {installTip && (
              <p
                id="account-menu-install-tip"
                role="status"
                className="px-2.5 pb-1.5 pl-9 text-[11px] leading-snug text-ink-dim"
              >
                {installTip}
              </p>
            )}
          </div>

          {/* Session */}
          <div className="border-t border-line p-1.5">
            <button
              type="button"
              role="menuitem"
              onClick={() =>
                runAndClose(async () => {
                  await logout();
                  navigate('/auth');
                })
              }
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-ink-muted transition hover:bg-danger/10 hover:text-danger focus:outline-none focus-visible:bg-danger/10 focus-visible:text-danger"
            >
              <LogOut className="h-4 w-4 shrink-0" />
              Sign Out
            </button>
          </div>
        </div>
      )}

      {/* Portaled: a fixed modal must not live in the header's stacking context. */}
      {dialog &&
        createPortal(
          <ViewBoundary fallback={null}>
            {dialog === 'merchant' && <BecomeMerchantModal isOpen onClose={closeDialog} />}
            {dialog === 'settings' && <SettingsModal isOpen onClose={closeDialog} />}
            {dialog === 'guide' && <RallyGuideModal isOpen onClose={closeDialog} />}
          </ViewBoundary>,
          document.body
        )}
    </div>
  );
};
