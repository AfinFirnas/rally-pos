import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  BadgeCheck,
  CalendarDays,
  Clock,
  Flame,
  Images,
  MapPin,
  Package,
  QrCode,
  ScanLine,
  Sparkles,
  Store,
  Ticket,
  Trophy,
  WalletCards,
  WifiOff,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useAppActions, useSession, type DemoPresetRole } from '../../../context/AppContext';
import { soundFeedback } from '../../../lib/soundFeedback';
import { EventSpotlightCard } from '../../events/components/EventSpotlightCard';
import { formatEventDateRange } from '../../events/eventSchedule';
import { DemoPresetPicker, DemoTicketHint } from '../../identity/components/DemoPresetPicker';
import { SHOW_DEMO_PREVIEW } from '../../identity/demoPreview';
import { AUTH_REGISTER_PATH, EVENT_HUB_PATH, LANDING_SECTIONS, publicEventDestination } from '../landingRoutes';
import { eventGridClass, publicEventPhase, publicEventsApi, showsBoothCount, type PublicEvent } from '../publicEvents';
import { LandingNavbar, scrollToSection } from '../components/LandingNavbar';
import { MiniStampStrip, PassportShowcase } from '../components/PassportShowcase';

// ============================================================================
// HERO
// ============================================================================

const DemoPreviewCard: React.FC = () => {
  const { isDemoMode } = useSession();
  const { loginWithDemoAccount } = useAppActions();
  const navigate = useNavigate();
  const [preset, setPreset] = useState<DemoPresetRole>('fresh_buyer');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const launch = async () => {
    setError(null);
    setBusy(true);
    try {
      await soundFeedback.unlockAudioContext();
      await loginWithDemoAccount(preset);
      navigate(EVENT_HUB_PATH, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to launch Interactive Demo Preview.');
      setBusy(false);
    }
  };

  return (
    <div className="sky-glass p-4 sm:p-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
          <Zap className="h-4 w-4 text-flame-300" aria-hidden="true" />
          Interactive Demo Preview
        </h2>
        <span className="text-[11px] font-medium text-ink-muted">{isDemoMode ? 'Offline-Ready' : 'Quick Preview'}</span>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
        <DemoTicketHint />
      </p>
      {error && (
        <p role="alert" className="mt-3 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
          {error}
        </p>
      )}
      <DemoPresetPicker value={preset} onChange={setPreset} onLaunch={() => void launch()} busy={busy} />
    </div>
  );
};

const Hero: React.FC = () => {
  const { currentUser } = useSession();
  return (
    <section className="relative overflow-hidden" aria-labelledby="landing-hero-title">
      <div className="landing-stars" aria-hidden="true" />
      <div className="landing-glow" aria-hidden="true" />
      <div className="relative mx-auto grid max-w-7xl items-center gap-8 px-4 pb-12 pt-8 sm:pt-12 lg:grid-cols-2 lg:gap-6 lg:pb-10 lg:pt-6">
        <div className="min-w-0 space-y-5 sm:space-y-6 lg:space-y-4">
          <p className="landing-eyebrow inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold">
            <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>QRIS POS, Photo Packs &amp; Stamp Rally</span>
          </p>

          <h1
            id="landing-hero-title"
            className="text-[2rem] font-semibold leading-[1.1] tracking-tight text-ink [text-wrap:balance] sm:text-5xl lg:text-[3.25rem]"
          >
            Instant QRIS Checkout.
            <span className="landing-accent-text block">HD Photo Packs Unlocked.</span>
          </h1>

          <p className="max-w-xl text-sm leading-relaxed text-ink-soft sm:text-base lg:text-[15px]">
            RallyPOS runs the convention table. Booths charge the exact total by QRIS in a few taps. Fans unlock HD
            digital photo packs the moment they buy, climb each booth’s live fanmeet podium, and collect a stamp from
            every booth on the way.
          </p>

          <div className="flex flex-wrap items-center gap-3">
            <Link to={AUTH_REGISTER_PATH} className="landing-cta min-h-[46px] px-5 text-sm">
              Get Started
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
            <a
              href="#live-events"
              onClick={(e) => {
                e.preventDefault();
                scrollToSection('live-events');
              }}
              className="tm-btn-ghost min-h-[46px] px-4 text-sm"
            >
              <CalendarDays className="h-4 w-4" aria-hidden="true" />
              Browse Live Events
            </a>
            {currentUser && (
              <Link to={EVENT_HUB_PATH} className="tm-btn-ghost min-h-[46px] px-4 text-sm">
                Open Event Hub
              </Link>
            )}
          </div>

          <MiniStampStrip />

          {SHOW_DEMO_PREVIEW && !currentUser && (
            <div className="max-w-xl">
              <DemoPreviewCard />
            </div>
          )}
        </div>

        <PassportShowcase />
      </div>
    </section>
  );
};

// ============================================================================
// BELOW THE FOLD
// ============================================================================

const SectionHeading: React.FC<{ eyebrow: string; title: string; lede: string; id: string }> = ({
  eyebrow,
  title,
  lede,
  id,
}) => (
  <div className="max-w-2xl">
    <p className="landing-eyebrow inline-flex rounded-full px-3 py-1 text-xs font-semibold">{eyebrow}</p>
    <h2 id={id} className="mt-3 text-2xl font-semibold tracking-tight text-ink sm:text-3xl [text-wrap:balance]">
      {title}
    </h2>
    <p className="mt-2 text-sm leading-relaxed text-ink-soft sm:text-base">{lede}</p>
  </div>
);

interface FeatureCard {
  icon: LucideIcon;
  title: string;
  body: React.ReactNode;
}

const VISITOR_STEPS: readonly FeatureCard[] = [
  {
    icon: QrCode,
    title: 'Get Your QR',
    body: 'Create a free account with your email. One personal QR works at every booth. Only events marked Ticket required ask for an Event Ticket Code first.',
  },
  {
    icon: WalletCards,
    title: 'Pay by QRIS at the Booth',
    body: 'Scan the booth’s QRIS for the exact total and show your RallyPOS QR. No QR at hand? Scan the claim code on the seller’s screen after you pay.',
  },
  {
    icon: Images,
    title: 'Unlock HD Photo Packs',
    body: 'Buy a digital photo pack and it opens in My Collection right away, ready to view and download in full quality.',
  },
  {
    icon: Trophy,
    title: 'Climb the Podium, Collect Stamps',
    body: 'What you spend counts on the event leaderboard and on each booth’s live supporter podium, and booths stamp your passport. Rankings are public, but you can appear as Anonymous.',
  },
];

const BOOTH_FEATURES: readonly FeatureCard[] = [
  {
    icon: Package,
    title: 'Photo-First POS with Live Stock',
    body: 'Big photo tiles you can hit without looking twice, live stock per item and Sold Out guards that stop overselling.',
  },
  {
    icon: WalletCards,
    title: 'Exact-Amount QRIS + Offline Queue',
    body: 'Show a dynamic QRIS for the exact total. Spotty venue Wi-Fi? Sales queue offline and sync when you’re back.',
  },
  {
    icon: Images,
    title: 'Sell HD Digital Photo Packs',
    body: 'Upload an album and sell it as a menu item. Buyers get it the moment you complete the sale: nothing to print, nothing to run out of.',
  },
  {
    icon: Trophy,
    title: 'Live Fanmeet Supporter Podium',
    body: 'Put your top supporters on a live podium during the event, and thank them with perks at your fanmeet.',
  },
  {
    icon: BadgeCheck,
    title: 'Reusable Brand Profile & Stamp',
    body: 'Set up your brand once and bring it to every event, with your own mascot or custom stamp badge.',
  },
  {
    icon: ScanLine,
    title: 'Walk-Up Claim QRs',
    body: 'Sold to someone without a pass? Hand them a claim QR so they collect the stamp and receipt later.',
  },
];

const FeatureGrid: React.FC<{ items: readonly FeatureCard[]; numbered?: boolean }> = ({ items, numbered }) => (
  <ol className={`mt-8 grid gap-4 sm:grid-cols-2 ${items.length % 3 === 0 ? 'lg:grid-cols-3' : 'lg:grid-cols-4'}`}>
    {items.map((item, i) => {
      const Icon = item.icon;
      return (
        <li key={item.title} className="sky-glass flex flex-col gap-3 p-5">
          <div className="flex items-center justify-between">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-line bg-raised text-brand-highlight">
              <Icon className="h-5 w-5" aria-hidden="true" />
            </span>
            {numbered && (
              <span className="font-mono text-xs font-semibold text-ink-dim tabular-nums" aria-hidden="true">
                0{i + 1}
              </span>
            )}
          </div>
          <h3 className="text-base font-semibold text-ink">{item.title}</h3>
          <p className="text-sm leading-relaxed text-ink-muted">{item.body}</p>
        </li>
      );
    })}
  </ol>
);

const HowItWorks: React.FC = () => (
  <section id="how-it-works" className="scroll-mt-20 mx-auto max-w-7xl px-4 py-14 sm:py-20" aria-labelledby="hiw-title">
    <SectionHeading
      id="hiw-title"
      eyebrow="For Visitors"
      title="How It Works"
      lede="From sign-up to a full stamp passport in four steps, all from your phone."
    />
    <FeatureGrid items={VISITOR_STEPS} numbered />
    <p className="mt-5 flex items-start gap-2 text-sm text-ink-muted">
      <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-flame-300" aria-hidden="true" />
      <span>
        Booth catalogs are discovered in person at the venue: RallyPOS never publishes booth menus or prices online, so
        the hunt stays on the show floor.
      </span>
    </p>
  </section>
);

const ForBooths: React.FC = () => (
  <section id="for-booths" className="scroll-mt-20 mx-auto max-w-7xl px-4 py-14 sm:py-20" aria-labelledby="fb-title">
    <SectionHeading
      id="fb-title"
      eyebrow="For Artist Alley & Booth Tenants"
      title="Run Your Booth from Your Phone"
      lede="Everything a busy artist alley table needs, from brand setup to the last sale of the day."
    />
    <FeatureGrid items={BOOTH_FEATURES} />
    <div className="mt-8">
      <Link to={AUTH_REGISTER_PATH} className="landing-cta min-h-[46px] px-5 text-sm">
        <Store className="h-4 w-4" aria-hidden="true" />
        Set Up Your Booth
        <ArrowRight className="h-4 w-4" aria-hidden="true" />
      </Link>
    </div>
  </section>
);

const EventCard: React.FC<{ event: PublicEvent; signedIn: boolean }> = ({ event, signedIn }) => {
  const phase = publicEventPhase(event);
  const dateLabel = formatEventDateRange(event.date, event.end_date);
  return (
    <li>
      <Link
        to={publicEventDestination(event.id, signedIn)}
        className="sky-glass group flex h-full flex-col gap-3 p-5 transition hover:border-line-strong"
      >
        <div className="flex flex-wrap items-center gap-2">
          {phase === 'live' ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-money/40 bg-money/10 px-2.5 py-0.5 text-xs font-semibold text-success-300">
              <span className="h-1.5 w-1.5 rounded-full bg-money" aria-hidden="true" />
              Live
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-raised px-2.5 py-0.5 text-xs font-semibold text-ink-soft">
              <CalendarDays className="h-3 w-3" aria-hidden="true" />
              {phase === 'upcoming' ? 'Upcoming' : 'Still Open'}
            </span>
          )}
          {event.ticketing_label && (
            <span className="landing-eyebrow inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold">
              <Ticket className="h-3 w-3" aria-hidden="true" />
              {event.ticketing_label}
            </span>
          )}
        </div>
        <h3 className="text-lg font-semibold text-ink">{event.name}</h3>
        {event.description && <p className="line-clamp-2 text-sm text-ink-muted">{event.description}</p>}
        <dl className="mt-auto space-y-1.5 text-sm text-ink-soft">
          {dateLabel && (
            <div className="flex items-center gap-2">
              <dt className="sr-only">Date</dt>
              <CalendarDays className="h-4 w-4 shrink-0 text-ink-dim" aria-hidden="true" />
              <dd>{dateLabel}</dd>
            </div>
          )}
          {event.time && (
            <div className="flex items-center gap-2">
              <dt className="sr-only">Time</dt>
              <Clock className="h-4 w-4 shrink-0 text-ink-dim" aria-hidden="true" />
              <dd>{event.time}</dd>
            </div>
          )}
          {event.location && (
            <div className="flex items-center gap-2">
              <dt className="sr-only">Location</dt>
              <MapPin className="h-4 w-4 shrink-0 text-ink-dim" aria-hidden="true" />
              <dd>{event.location}</dd>
            </div>
          )}
          {showsBoothCount(event.booth_count) && (
            <div className="flex items-center gap-2">
              <dt className="sr-only">Booths</dt>
              <Store className="h-4 w-4 shrink-0 text-ink-dim" aria-hidden="true" />
              <dd className="tabular-nums">{event.booth_count} booths</dd>
            </div>
          )}
        </dl>
        <span className="inline-flex items-center gap-1 text-sm font-semibold text-brand-highlight">
          {signedIn ? 'Open Event Hub' : 'Sign in to join'}
          <ArrowRight className="h-4 w-4 transition group-hover:translate-x-0.5" aria-hidden="true" />
        </span>
      </Link>
    </li>
  );
};

/** What the Live Events section shows once the list has loaded. */
export const LiveEventsList: React.FC<{ events: readonly PublicEvent[]; signedIn: boolean }> = ({
  events,
  signedIn,
}) => {
  if (events.length === 0) {
    return (
      <p className="sky-glass mt-8 flex items-center gap-2 p-5 text-sm text-ink-muted">
        <CalendarDays className="h-4 w-4" aria-hidden="true" />
        No live events right now. New conventions are announced here first.
      </p>
    );
  }
  if (events.length === 1) {
    const [event] = events;
    return (
      <div className="mt-8">
        <EventSpotlightCard
          event={event}
          actions={
            <Link to={publicEventDestination(event.id, signedIn)} className="landing-cta min-h-[46px] px-5 text-sm">
              {signedIn ? 'Open Event Hub' : 'Sign in to join'}
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          }
        />
      </div>
    );
  }
  return (
    <ul className={`mt-8 grid gap-4 ${eventGridClass(events.length)}`}>
      {events.map((ev) => (
        <EventCard key={ev.id} event={ev} signedIn={signedIn} />
      ))}
    </ul>
  );
};

const LiveEvents: React.FC = () => {
  const { currentUser } = useSession();
  const [events, setEvents] = useState<PublicEvent[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    publicEventsApi
      .listPublicEvents()
      .then((list) => !cancelled && setEvents(list))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <section id="live-events" className="scroll-mt-20 mx-auto max-w-7xl px-4 py-14 sm:py-20" aria-labelledby="le-title">
      <SectionHeading
        id="le-title"
        eyebrow="Live & Upcoming"
        title="Live Events"
        lede="Conventions running on RallyPOS right now or coming soon."
      />
      {failed ? (
        <p className="sky-glass mt-8 flex items-center gap-2 p-5 text-sm text-ink-muted">
          <WifiOff className="h-4 w-4" aria-hidden="true" />
          Couldn’t load events right now. Please try again in a moment.
        </p>
      ) : events === null ? (
        <ul className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true" aria-label="Loading events">
          {[0, 1, 2].map((i) => (
            <li key={i} className="sky-glass h-56 animate-pulse motion-reduce:animate-none" />
          ))}
        </ul>
      ) : (
        <LiveEventsList events={events} signedIn={Boolean(currentUser)} />
      )}
    </section>
  );
};

const LandingFooter: React.FC = () => (
  <footer className="border-t border-line sky-chrome-low">
    <div className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-3 px-4 py-6 text-xs text-ink-muted sm:flex-row sm:items-center">
      <span className="flex items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded-md bg-brand">
          <QrCode className="h-3.5 w-3.5 text-on-brand" aria-hidden="true" />
        </span>
        <span className="font-semibold text-ink">RallyPOS</span>
        <span>· QRIS POS, Photo Packs &amp; Stamp Rally</span>
      </span>
      <span className="flex items-center gap-1.5">
        <Flame className="h-3.5 w-3.5 text-flame-300" aria-hidden="true" />
        Made for artist alleys and the people who love them.
      </span>
    </div>
  </footer>
);

// ============================================================================
// PAGE
// ============================================================================

export const LandingPage: React.FC = () => {
  useEffect(() => {
    // Deep links like /#for-booths: the section only exists after React renders.
    const id = window.location.hash.slice(1);
    if (LANDING_SECTIONS.some((s) => s.id === id)) {
      requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: 'start' }));
    }
  }, []);

  return (
    <div className="flex min-h-screen flex-col text-ink">
      <LandingNavbar />
      <main className="flex-1">
        <Hero />
        <HowItWorks />
        <ForBooths />
        <LiveEvents />
      </main>
      <LandingFooter />
    </div>
  );
};

export default LandingPage;
