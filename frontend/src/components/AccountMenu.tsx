import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowLeftRight,
  ChevronDown,
  LogOut,
  Shield,
  Store,
  Trophy,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { isMerchant, isOrganizer } from '../lib/roles';
import { BecomeMerchantModal } from './BecomeMerchantModal';

/**
 * Top-right account trigger (avatar + chevron) and its popover menu. Profile,
 * Organizer Admin, view switching and Sign Out live here so the left nav
 * stays on Events / Event Hub and Sign Out can't be tapped by accident.
 */
export const AccountMenu: React.FC = () => {
  const { currentUser, userTenants, activeViewMode, switchViewMode, logout } = useApp();
  const navigate = useNavigate();
  const location = useLocation();

  const [open, setOpen] = useState(false);
  const [merchantModalOpen, setMerchantModalOpen] = useState(false);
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

  // Move focus into the menu when it opens (keyboard users land on item 1).
  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [open]);

  // Any route change closes it.
  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);

  if (!currentUser) return null;

  const merchant = isMerchant(currentUser);
  const organizer = isOrganizer(currentUser);
  const brandName = userTenants[0]?.brand_name ?? null;
  const initial = currentUser.username.slice(0, 1).toUpperCase();
  const nextViewMode = activeViewMode === 'merchant' ? 'buyer' : 'merchant';

  const runAndClose = (action: () => void | Promise<void>) => {
    setOpen(false);
    void action();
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

  const itemClass = (active = false) =>
    `flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition focus:outline-none ${
      active
        ? 'bg-raised text-ink'
        : 'text-ink-muted hover:bg-raised hover:text-ink focus-visible:bg-raised focus-visible:text-ink'
    }`;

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
        <span
          className={`flex h-8 w-8 items-center justify-center rounded-full border bg-raised text-xs font-semibold text-ink transition ${
            isOnProfile
              ? 'border-brand ring-2 ring-brand/35'
              : 'border-line group-hover:border-line-strong'
          }`}
        >
          {initial}
        </span>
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
          className="absolute right-0 top-full z-50 mt-2 w-60 overflow-hidden rounded-xl border border-line bg-overlay shadow-2xl shadow-black/50"
        >
          {/* Header (not interactive) */}
          <div className="px-3.5 py-3">
            <p className="truncate text-sm font-semibold text-ink">{currentUser.username}</p>
            <p className="truncate text-xs text-ink-dim">{currentUser.email}</p>
            <div className="mt-2 flex flex-wrap gap-1">
              <span className="rounded-md border border-line bg-raised px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                Attendee
              </span>
              {merchant && (
                <span
                  className="max-w-full truncate rounded-md border border-line bg-raised px-1.5 py-0.5 text-[10px] font-medium text-ink-muted"
                  title={brandName ?? undefined}
                >
                  Booth Creator{brandName ? ` · ${brandName}` : ''}
                </span>
              )}
              {organizer && (
                <span className="rounded-md border border-line bg-raised px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                  Organizer
                </span>
              )}
            </div>
          </div>

          {/* Account actions */}
          <div className="border-t border-line p-1.5">
            <button
              type="button"
              role="menuitem"
              aria-current={isOnProfile ? 'page' : undefined}
              onClick={() => runAndClose(() => navigate('/profile'))}
              className={itemClass(isOnProfile)}
            >
              <Trophy className="h-4 w-4 shrink-0" />
              <span className="flex-1">Profile &amp; Trophy Case</span>
              {isOnProfile && <span className="h-1.5 w-1.5 rounded-full bg-brand" aria-hidden="true" />}
            </button>

            {!merchant && (
              <button
                type="button"
                role="menuitem"
                onClick={() => runAndClose(() => setMerchantModalOpen(true))}
                className={itemClass()}
              >
                <Store className="h-4 w-4 shrink-0" />
                Unlock a Booth
              </button>
            )}

            {merchant && (
              <button
                type="button"
                role="menuitem"
                onClick={() =>
                  runAndClose(async () => {
                    try {
                      await switchViewMode(nextViewMode);
                    } catch {
                      // Only possible once a booth is unlocked; nothing to show.
                    }
                  })
                }
                className={itemClass()}
              >
                <ArrowLeftRight className="h-4 w-4 shrink-0" />
                Switch to {nextViewMode === 'merchant' ? 'Booth' : 'Buyer'} View
              </button>
            )}

            {organizer && (
              <button
                type="button"
                role="menuitem"
                aria-current={location.pathname.startsWith('/admin') ? 'page' : undefined}
                onClick={() => runAndClose(() => navigate('/admin'))}
                className={itemClass(location.pathname.startsWith('/admin'))}
              >
                <Shield className="h-4 w-4 shrink-0" />
                Organizer Admin
              </button>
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

      {/* Portaled: the header's backdrop-filter would otherwise trap a fixed modal. */}
      {createPortal(
        <BecomeMerchantModal isOpen={merchantModalOpen} onClose={() => setMerchantModalOpen(false)} />,
        document.body
      )}
    </div>
  );
};
