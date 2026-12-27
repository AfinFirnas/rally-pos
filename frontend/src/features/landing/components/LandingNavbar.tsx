import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Menu, QrCode, X } from 'lucide-react';
import { useSession } from '../../../context/AppContext';
import { OfflineSyncBadge } from '../../../components/OfflineSyncBadge';
import {
  AUTH_PATH,
  AUTH_REGISTER_PATH,
  LANDING_SECTIONS,
  landingNavCta,
  type LandingSectionId,
} from '../landingRoutes';
import { ThemeToggle } from './ThemeToggle';

/** Smooth-scroll to an in-page section (instant when reduced motion is requested). */
export function scrollToSection(id: LandingSectionId): void {
  const el = document.getElementById(id);
  if (!el) return;
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  window.history.replaceState(null, '', `#${id}`);
}

export const LandingNavbar: React.FC = () => {
  const { currentUser, isDemoMode } = useSession();
  const cta = landingNavCta(Boolean(currentUser));
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenuOpen(false);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  const onAnchor = (e: React.MouseEvent<HTMLAnchorElement>, id: LandingSectionId) => {
    e.preventDefault();
    setMenuOpen(false);
    scrollToSection(id);
  };

  return (
    <header className="sticky top-0 z-40 border-b border-line sky-chrome">
      {/* 3-column grid on md+: the section links stay dead-center whatever the
          side columns hold (sync state, signed-in CTA). */}
      <div className="mx-auto grid h-14 max-w-7xl grid-cols-[1fr_auto] items-center gap-2 px-3 sm:gap-3 sm:px-4 md:grid-cols-[1fr_auto_1fr]">
        {/* One line high: a name that does not fit beside the controls wraps out
            of sight as a whole, so nothing ever covers half of it. */}
        <Link
          to="/"
          className="flex h-7 min-w-0 flex-wrap items-center gap-x-2 justify-self-start overflow-hidden text-ink"
          aria-label="RallyPOS home"
        >
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-brand">
            <QrCode className="h-4 w-4 text-on-brand" aria-hidden="true" />
          </span>
          <span className="whitespace-nowrap text-base font-semibold tracking-tight">RallyPOS</span>
          {isDemoMode && (
            <span className="hidden rounded-md border border-line bg-raised px-1.5 py-0.5 text-[10px] font-medium text-ink-muted sm:inline">
              Demo
            </span>
          )}
        </Link>

        <nav className="hidden items-center gap-1 md:flex" aria-label="Homepage sections">
          {LANDING_SECTIONS.map((s) => (
            <a
              key={s.id}
              href={`#${s.id}`}
              onClick={(e) => onAnchor(e, s.id)}
              className="landing-nav-link whitespace-nowrap rounded-lg px-2 py-2 text-sm font-medium text-ink-muted transition hover:text-ink lg:px-3"
            >
              {s.label}
            </a>
          ))}
        </nav>

        <div className="flex shrink-0 items-center gap-1.5 justify-self-end max-[359px]:gap-1 sm:gap-2">
          <OfflineSyncBadge pill labelFrom="lg" />
          <ThemeToggle />

          {currentUser ? (
            <Link
              to={cta.to}
              className="inline-flex min-h-[32px] items-center gap-1 whitespace-nowrap rounded-full border border-brand-highlight/60 bg-brand/15 px-3 text-xs font-semibold tracking-wide text-ink transition hover:bg-brand/25 max-[389px]:px-2.5"
            >
              <span className="hidden md:inline">{cta.label}</span>
              <span className="md:hidden">{cta.shortLabel}</span>
              <ArrowRight className="h-3.5 w-3.5 max-[389px]:hidden" aria-hidden="true" />
            </Link>
          ) : (
            <>
              <Link
                to={AUTH_PATH}
                className="landing-nav-link hidden h-8 items-center whitespace-nowrap rounded-lg px-2.5 text-xs font-medium text-ink-muted transition hover:text-ink sm:inline-flex"
              >
                Sign in
              </Link>
              <Link
                to={AUTH_REGISTER_PATH}
                className="group inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-brand px-3.5 text-xs font-semibold text-on-brand transition hover:bg-brand-hover max-[359px]:px-2"
              >
                Sign up
                <ArrowRight
                  className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5 motion-reduce:transform-none max-[359px]:hidden"
                  aria-hidden="true"
                />
              </Link>
            </>
          )}

          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            aria-expanded={menuOpen}
            aria-controls="landing-mobile-menu"
            aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-line bg-surface/70 text-ink-muted transition hover:text-ink md:hidden"
          >
            {menuOpen ? <X className="h-4 w-4" aria-hidden="true" /> : <Menu className="h-4 w-4" aria-hidden="true" />}
          </button>
        </div>
      </div>

      {menuOpen && (
        <nav
          id="landing-mobile-menu"
          aria-label="Homepage sections"
          className="motion-pop border-t border-line bg-overlay px-3 py-2 md:hidden"
        >
          {LANDING_SECTIONS.map((s) => (
            <a
              key={s.id}
              href={`#${s.id}`}
              onClick={(e) => onAnchor(e, s.id)}
              className="flex min-h-[44px] items-center rounded-lg px-3 text-sm font-medium text-ink-soft transition hover:bg-raised hover:text-ink"
            >
              {s.label}
            </a>
          ))}
        </nav>
      )}
    </header>
  );
};
