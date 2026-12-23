import React from 'react';
import { Link } from 'react-router-dom';
import {
  Award,
  Calendar,
  CalendarCheck,
  CheckCircle2,
  Lock,
  Package,
  QrCode,
  ShoppingBag,
  Sparkles,
  Stamp,
  Store,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { ProfileAvatarHero } from '../../features/identity/components/ProfileAvatarEditor';
import { isMerchant, isOrganizer } from '../../features/identity/roles';
import { formatIdr } from '../../features/sales/ledgerEngine';
import { formatPoints } from '../../features/sales/scoring';
import { resolveStampImage } from '../../lib/stampBadge';
import {
  BUYER_TROPHY_BADGES,
  type AppUser,
  type EventAlbumEntry,
  type GlobalProfileStats,
} from './profileStats';

interface StatCardProps {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: React.ReactNode;
  caption: string;
  valueClassName?: string;
}

const StatCard: React.FC<StatCardProps> = ({
  icon: Icon,
  label,
  value,
  caption,
  valueClassName = 'text-ink',
}) => (
  <div className="rounded-xl border border-line bg-surface p-4">
    <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-ink-muted">
      <Icon className="h-3.5 w-3.5 text-ink-dim" />
      <span>{label}</span>
    </div>
    <p className={`mt-2 text-2xl font-semibold tabular-nums ${valueClassName}`}>{value}</p>
    <p className="mt-1 text-xs text-ink-dim tabular-nums">{caption}</p>
  </div>
);

interface ProfileIdentityHeaderProps {
  currentUser: AppUser;
  tenantBrandNames: readonly string[];
  onOpenMerchantModal: () => void;
}

export const ProfileIdentityHeader: React.FC<ProfileIdentityHeaderProps> = ({
  currentUser,
  tenantBrandNames,
  onOpenMerchantModal,
}) => (
  <section className="rounded-2xl border border-line bg-surface p-6">
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div className="flex items-start gap-4">
        <ProfileAvatarHero />
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold text-ink">{currentUser.username}</h1>
            <span className="text-xs font-medium text-ink-muted">&middot; Visitor</span>
            {isMerchant(currentUser) && (
              <span className="text-xs font-medium text-ink-muted">&middot; Tenant</span>
            )}
            {isOrganizer(currentUser) && (
              <span className="text-xs font-medium text-ink-muted">&middot; Organizer</span>
            )}
          </div>
          <p className="mt-0.5 text-sm text-ink-dim">{currentUser.email}</p>
          {tenantBrandNames.length > 0 && (
            <p className="mt-1 text-xs font-medium text-ink-muted">
              Tenant Brand{tenantBrandNames.length > 1 ? 's' : ''}: {tenantBrandNames.join(', ')}
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {!isMerchant(currentUser) && (
          <button
            type="button"
            onClick={onOpenMerchantModal}
            className="tm-btn-primary min-h-[40px] gap-2 px-4 py-2 text-xs"
          >
            <Store className="h-4 w-4" />
            Register as Tenant
          </button>
        )}
        <Link to="/events" className="tm-btn-ghost min-h-[40px] gap-2 px-4 py-2 text-xs">
          <Calendar className="h-4 w-4" />
          Browse Events
        </Link>
      </div>
    </div>
  </section>
);

interface MerchantStatsSectionProps {
  brandLabel: string;
  boothEventsCount: number;
  stats: GlobalProfileStats;
}

export const MerchantStatsSection: React.FC<MerchantStatsSectionProps> = ({
  brandLabel,
  boothEventsCount,
  stats,
}) => (
  <section className="space-y-4">
    <div className="sky-glass flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2">
      <div className="flex items-center gap-2">
        <Store className="h-5 w-5 text-ink-muted" />
        <h2 className="text-lg font-semibold text-ink">Lifetime Tenant Stats</h2>
      </div>
      <span className="text-xs font-medium text-ink-muted">{brandLabel}</span>
    </div>

    <div className="grid gap-4 sm:grid-cols-3">
      <StatCard
        icon={TrendingUp}
        label="Cumulative Real Sales"
        value={formatIdr(stats.lifetimeMerchantSalesIdr)}
        caption="Exact unmultiplied IDR revenue across all events"
        valueClassName="text-money"
      />
      <StatCard
        icon={Package}
        label="Total Orders Fulfilled"
        value={stats.totalMerchantOrders}
        caption={`${stats.totalBoothStampsIssued} unique rally stamps issued`}
      />
      <StatCard
        icon={Sparkles}
        label="Lifetime Average Order Value"
        value={formatIdr(stats.merchantAvgOrderIdr)}
        caption={`Across ${boothEventsCount} booth event(s)`}
      />
    </div>

    {stats.merchantBadges.length > 0 && (
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <span className="text-xs font-semibold text-ink-muted">Tenant Milestones:</span>
        {stats.merchantBadges.map((badge) => (
          <span
            key={badge}
            className="inline-flex items-center gap-1 rounded-full border border-line bg-raised px-3 py-1 text-xs font-semibold text-ink"
          >
            <CheckCircle2 className="h-3 w-3 text-money" />
            {badge}
          </span>
        ))}
      </div>
    )}
  </section>
);

export const VisitorStatsSection: React.FC<{ stats: GlobalProfileStats }> = ({ stats }) => (
  <section className="space-y-4">
    <div className="sky-glass flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2">
      <div className="flex items-center gap-2">
        <ShoppingBag className="h-5 w-5 text-ink-muted" />
        <h2 className="text-lg font-semibold text-ink">Lifetime Visitor Stats</h2>
      </div>
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted">
        <Lock className="h-3.5 w-3.5 text-ink-dim" />
        Personal Spend Summary &middot; Private
      </span>
    </div>

    <div className="grid gap-4 sm:grid-cols-3">
      <StatCard
        icon={Wallet}
        label="Total Spent (Private)"
        value={formatIdr(stats.lifetimeActualSpentIdr)}
        caption="Across all attended events"
      />
      <StatCard
        icon={CalendarCheck}
        label="Events Attended"
        value={stats.eventsAttendedCount}
        caption="Verified via Event Ticket Code check-in"
      />
      <StatCard
        icon={Stamp}
        label="Unique Booths Stamped"
        value={stats.uniqueBoothsStampedCount}
        caption="Distinct creator booths stamped lifetime"
      />
    </div>
  </section>
);

export const TrophyBadgesSection: React.FC<{ earnedBadgeSet: ReadonlySet<string> }> = ({
  earnedBadgeSet,
}) => (
  <section className="space-y-4">
    <div className="sky-heading">
      <Award className="h-5 w-5 text-ink-muted" />
      <h2 className="text-lg font-semibold text-ink">Earned Badges Trophy Case</h2>
    </div>

    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {BUYER_TROPHY_BADGES.map((badge) => {
        const Icon = badge.icon;
        const unlocked = earnedBadgeSet.has(badge.id);

        return (
          <div
            key={badge.id}
            className={`rounded-2xl border p-4 transition ${
              unlocked ? badge.accentClass : 'border-line bg-surface text-ink-dim opacity-60'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-recess">
                <Icon className="h-5 w-5" />
              </div>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
                  unlocked ? 'bg-recess text-ink' : 'bg-raised text-ink-dim'
                }`}
              >
                {unlocked ? 'Unlocked' : 'Locked'}
              </span>
            </div>
            <h3 className="mt-3 text-sm font-semibold text-ink">{badge.title}</h3>
            <p className="mt-1 text-xs text-ink-muted">{badge.description}</p>
          </div>
        );
      })}
    </div>
  </section>
);

export const EventAlbumsSection: React.FC<{ albums: readonly EventAlbumEntry[] }> = ({ albums }) => (
  <section className="space-y-4">
    <div className="sky-glass flex items-center justify-between gap-2 rounded-xl px-3 py-2">
      <div className="flex items-center gap-2">
        <QrCode className="h-5 w-5 text-ink-muted" />
        <h2 className="text-lg font-semibold text-ink">Event History &amp; Stamp Albums</h2>
      </div>
      <Link to="/events" className="text-xs font-semibold text-brand-highlight hover:text-ink">
        Join another event &rarr;
      </Link>
    </div>

    {albums.length === 0 ? (
      <div className="rounded-2xl border border-dashed border-line bg-surface/95 p-8 text-center">
        <p className="text-sm font-medium text-ink">You haven&apos;t joined any events yet.</p>
        <p className="mt-1 text-xs text-ink-dim tabular-nums">
          Head to Events and enter your Event Ticket Code to unlock Stamp #1!
        </p>
        <Link to="/events" className="tm-btn-primary mt-4 gap-2 px-4 py-2 text-xs">
          Open Event Directory
        </Link>
      </div>
    ) : (
      <div className="grid gap-4 md:grid-cols-2">
        {albums.map((album) => (
          <EventAlbumCard key={album.event.id} album={album} />
        ))}
      </div>
    )}
  </section>
);

const EventAlbumCard: React.FC<{ album: EventAlbumEntry }> = ({ album }) => {
  const { event, participant, points, myBooth, stamps, eventBooths } = album;
  const totalAlbumSlots = eventBooths.length + 1;
  const checkInUnlocked = stamps.some((s) => s.stamp_type === 'checkin');
  const stampedBoothIds = new Set(
    stamps
      .filter((s) => s.stamp_type === 'booth' && s.tenant_event_id !== null)
      .map((s) => s.tenant_event_id as string)
  );

  return (
    <div className="rounded-2xl border border-line bg-surface p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
              event.status === 'active'
                ? 'bg-money/10 text-money'
                : 'bg-raised text-ink-muted'
            }`}
          >
            {event.status === 'active' ? 'Live Active' : 'Archived'}
          </span>
          <h3 className="mt-1.5 text-base font-semibold text-ink">{event.name}</h3>
        </div>

        <Link to={`/event/${event.id}`} className="tm-btn-secondary rounded-lg px-3 py-1.5 text-xs">
          Open Hub
        </Link>
      </div>

      {participant && (
        <div className="mt-3 grid grid-cols-3 gap-2 rounded-xl border border-line bg-recess p-3 text-xs tabular-nums">
          <div>
            <span className="text-ink-dim">Total Spent</span>
            <p className="font-semibold text-ink">{formatIdr(participant.actual_spent_idr)}</p>
          </div>
          <div>
            <span className="text-ink-dim">Leaderboard</span>
            <p className="font-semibold text-ink">{formatPoints(points)}</p>
          </div>
          <div>
            <span className="text-ink-dim">Stamps</span>
            <p className="font-semibold text-ink">
              {stamps.length} / {totalAlbumSlots}
            </p>
          </div>
        </div>
      )}

      {myBooth && (
        <div className="mt-2 rounded-xl border border-line bg-raised px-3 py-2 text-xs text-ink-muted">
          Booth <strong className="font-semibold text-ink">{myBooth.booth_number}</strong> &middot;{' '}
          {myBooth.brand_name} &mdash; Real Sales:{' '}
          <strong className="font-semibold text-ink tabular-nums">
            {formatIdr(myBooth.event_sales_idr)}
          </strong>
        </div>
      )}

      {participant && (
        <div className="mt-4 flex flex-wrap gap-2">
          <div
            className={`flex h-12 w-12 flex-col items-center justify-center rounded-xl border text-[10px] font-bold ${
              checkInUnlocked
                ? 'border-brand/50 bg-brand/15 text-ink'
                : 'border-line bg-recess text-ink-dim'
            }`}
            title="Stamp #1: Event Check-In"
          >
            <CheckCircle2 className="h-4 w-4" />
            <span>#1</span>
          </div>

          {eventBooths.map((booth) => {
            const hasStamp = stampedBoothIds.has(booth.id);
            const resolvedSrc = booth.resolved_stamp_image_url
              ? resolveStampImage(booth.resolved_stamp_image_url, booth.brand_name) ?? undefined
              : undefined;

            return (
              <div
                key={booth.id}
                className={`flex h-12 w-12 items-center justify-center overflow-hidden rounded-xl border transition ${
                  hasStamp
                    ? 'border-line-strong bg-surface'
                    : 'border-line bg-recess opacity-40 grayscale'
                }`}
                title={`${booth.booth_number} ${booth.brand_name}${hasStamp ? ' (Stamped)' : ' (Locked)'}`}
              >
                {resolvedSrc ? (
                  <img
                    src={resolvedSrc}
                    alt={booth.brand_name}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <span className="text-[10px] font-semibold text-ink-muted">
                    {booth.booth_number}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};