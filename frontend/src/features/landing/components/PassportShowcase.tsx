import React from 'react';
import {
  Award,
  Cat,
  Check,
  Images,
  Lock,
  Palette,
  Shirt,
  Sparkles,
  Star,
  WalletCards,
  type LucideIcon,
} from 'lucide-react';
import { QrImage } from '../../../components/QrImage';

// ============================================================================
// Phase 16: Digital Stamp Passport showcase (pure vector: React + SVG + CSS).
//
// The phone is a device illustration, so its screen keeps a fixed dark UI in
// every sky (like a real phone); everything around it (glow, shadow, floating
// badges, strip) is wired to the Sky Hours tokens.
// ============================================================================

export const SHOWCASE_PASS_ID = '#7429';
export const SHOWCASE_STAMPS_COLLECTED = 12;
export const SHOWCASE_STAMPS_TOTAL = 24;
export const SHOWCASE_RANK = '#5';

interface ShowcaseStamp {
  label: string;
  icon: LucideIcon;
  stamped: boolean;
}

const PHONE_STAMPS: readonly ShowcaseStamp[] = [
  { label: 'Booth M18', icon: Cat, stamped: true },
  { label: 'KitsuneInk', icon: Palette, stamped: true },
  { label: 'Comifuro Arts', icon: Sparkles, stamped: true },
  { label: 'Merch Area', icon: Shirt, stamped: false },
];

/** One 1:1 stamp slot on the phone screen (fixed device palette). */
const PhoneStamp: React.FC<{ stamp: ShowcaseStamp }> = ({ stamp }) => {
  const Icon = stamp.icon;
  return (
    <div
      className={`relative flex aspect-square flex-col items-center justify-center gap-1 rounded-2xl border ${
        stamp.stamped ? 'border-[#f97316]/50 bg-[#2a1610]' : 'border-white/10 bg-white/[0.04]'
      }`}
    >
      <span
        className={`flex h-[54%] aspect-square items-center justify-center rounded-full border-2 border-dashed ${
          stamp.stamped ? 'border-[#fb923c] text-[#fdba74]' : 'border-white/25 text-white/40'
        }`}
      >
        <Icon className="h-[45%] w-[45%]" aria-hidden="true" />
      </span>
      <span className={`text-[9px] font-semibold ${stamp.stamped ? 'text-[#fed7aa]' : 'text-white/55'}`}>
        {stamp.label}
      </span>
      {stamp.stamped ? (
        <span className="absolute right-1.5 top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-[#f97316] text-white">
          <Check className="h-2.5 w-2.5" strokeWidth={3} aria-hidden="true" />
        </span>
      ) : (
        <span className="absolute right-1.5 top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-white/15 text-white/70">
          <Lock className="h-2.5 w-2.5" aria-hidden="true" />
        </span>
      )}
    </div>
  );
};

const PhoneMockup: React.FC = () => {
  const pct = Math.round((SHOWCASE_STAMPS_COLLECTED / SHOWCASE_STAMPS_TOTAL) * 100);
  return (
    <div className="landing-phone relative w-[270px] rotate-[8deg] rounded-[44px] border border-white/10 bg-[#05070d] p-[10px] xl:w-[290px]">
      {/* side buttons */}
      <span className="absolute -left-[3px] top-28 h-12 w-[3px] rounded-l bg-[#1b2030]" aria-hidden="true" />
      <span className="absolute -right-[3px] top-36 h-16 w-[3px] rounded-r bg-[#1b2030]" aria-hidden="true" />

      <div className="relative overflow-hidden rounded-[36px] bg-gradient-to-b from-[#121729] via-[#0e1220] to-[#0b0e19] px-4 pb-5 pt-3 text-white">
        {/* status bar + dynamic island */}
        <div className="flex items-center justify-between text-[10px] font-semibold text-white/80">
          <span>9:41</span>
          <span className="h-5 w-20 rounded-full bg-black" aria-hidden="true" />
          <span className="flex items-center gap-1" aria-hidden="true">
            <span className="h-2 w-3 rounded-sm bg-white/70" />
            <span className="h-2 w-4 rounded-sm border border-white/70" />
          </span>
        </div>

        {/* header */}
        <div className="mt-3 flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-gradient-to-br from-[#fb923c] to-[#e11d48]">
            <Star className="h-4 w-4 text-white" aria-hidden="true" />
          </span>
          <p className="flex-1 text-[13px] font-semibold leading-tight">
            Digital Stamp
            <br />
            Passport
          </p>
          <span className="rounded-md bg-white/10 px-1.5 py-0.5 font-mono text-[10px] text-white/80">
            {SHOWCASE_PASS_ID}
          </span>
        </div>

        {/* QR */}
        <div className="mt-3 flex flex-col items-center">
          <div className="rounded-2xl bg-white p-2.5 shadow-lg">
            <QrImage value="RALLYPOS-PASS-7429" size={104} level="M" bgColor="#ffffff" fgColor="#0b1026" />
          </div>
          <p className="mt-1.5 text-[10px] font-medium text-white/65">Visitor Ticket QR</p>
        </div>

        {/* stamps */}
        <div className="mt-3 grid grid-cols-2 gap-2.5">
          {PHONE_STAMPS.map((s) => (
            <PhoneStamp key={s.label} stamp={s} />
          ))}
        </div>

        {/* footer */}
        <div className="mt-3 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <p className="leading-tight">
              <span className="font-mono text-sm font-semibold tabular-nums">
                {SHOWCASE_STAMPS_COLLECTED} / {SHOWCASE_STAMPS_TOTAL}
              </span>
              <span className="block text-[9px] text-white/60">Stamps Collected</span>
            </p>
            <span className="whitespace-nowrap rounded-full bg-[#f97316]/20 px-2 py-0.5 text-[9px] font-semibold text-[#fdba74]">
              Rank {SHOWCASE_RANK}
            </span>
          </div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/10">
            <div className="h-full rounded-full bg-gradient-to-r from-[#f97316] to-[#e11d48]" style={{ width: `${pct}%` }} />
          </div>
        </div>
      </div>
    </div>
  );
};

interface FloatingBadgeSpec {
  kind: 'stamp' | 'seal';
  icon: LucideIcon;
  className: string;
  rotate: string;
  delay: string;
}

const FLOATING_BADGES: readonly FloatingBadgeSpec[] = [
  { kind: 'stamp', icon: Cat, className: 'left-[4%] top-[14%] h-16 w-16', rotate: '-10deg', delay: '0s' },
  { kind: 'seal', icon: Sparkles, className: 'right-[2%] top-[22%] h-16 w-16', rotate: '8deg', delay: '-1.6s' },
  { kind: 'seal', icon: Award, className: 'left-[1%] top-[62%] h-14 w-14', rotate: '-6deg', delay: '-2.2s' },
  { kind: 'stamp', icon: Star, className: 'right-[4%] top-[66%] h-16 w-16', rotate: '12deg', delay: '-4.4s' },
];

/** What one purchase does, on cards that overlap the phone. */
const PURCHASE_CARDS: ReadonlyArray<{ icon: LucideIcon; title: string; note: string; className: string; delay: string }> = [
  { icon: WalletCards, title: 'QRIS paid', note: 'Rp 85.000', className: 'left-0 top-[40%]', delay: '-3.1s' },
  { icon: Images, title: 'HD photo pack', note: 'Unlocked', className: 'right-0 top-[47%]', delay: '-0.8s' },
];

const PurchaseCard: React.FC<{ card: (typeof PURCHASE_CARDS)[number] }> = ({ card }) => {
  const Icon = card.icon;
  return (
    <span
      className={`landing-float absolute z-10 flex items-center gap-2.5 rounded-2xl border border-line-strong bg-surface px-3 py-2 shadow-lg ${card.className}`}
      style={{ '--float-delay': card.delay } as React.CSSProperties}
      aria-hidden="true"
    >
      <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand text-on-brand">
        <Icon className="h-4 w-4" />
      </span>
      <span className="leading-tight">
        <span className="block text-xs font-semibold text-ink">{card.title}</span>
        <span className="block text-[11px] text-ink-muted tabular-nums">{card.note}</span>
      </span>
    </span>
  );
};

/** Theme-aware floating 1:1 stamp or seal around the phone. */
const FloatingBadge: React.FC<{ spec: FloatingBadgeSpec }> = ({ spec }) => {
  const Icon = spec.icon;
  const style = { '--float-rotate': spec.rotate, '--float-delay': spec.delay } as React.CSSProperties;
  return (
    <span
      className={`landing-float absolute flex items-center justify-center border-2 bg-surface/85 shadow-md ${
        spec.kind === 'stamp'
          ? 'rounded-lg border-dashed border-flame-400/70 text-flame-300'
          : 'rounded-full border-brand-highlight/60 text-brand-highlight'
      } ${spec.className}`}
      style={style}
      aria-hidden="true"
    >
      <span className="flex h-[70%] w-[70%] items-center justify-center rounded-md border border-line bg-raised/80">
        <Icon className="h-1/2 w-1/2" />
      </span>
    </span>
  );
};

/** Desktop (lg+) hero showcase: tilted phone with floating badges. */
export const PassportShowcase: React.FC = () => (
  <div
    className="relative hidden min-h-[600px] items-center justify-center lg:flex"
    role="img"
    aria-label={`Digital Stamp Passport preview: pass ${SHOWCASE_PASS_ID}, ${SHOWCASE_STAMPS_COLLECTED} of ${SHOWCASE_STAMPS_TOTAL} stamps collected, rank ${SHOWCASE_RANK}, a QRIS payment and an unlocked HD photo pack`}
  >
    {FLOATING_BADGES.map((b, i) => (
      <FloatingBadge key={i} spec={b} />
    ))}
    <PhoneMockup />
    {PURCHASE_CARDS.map((card) => (
      <PurchaseCard key={card.title} card={card} />
    ))}
  </div>
);

const STRIP_STAMPS: readonly ShowcaseStamp[] = [...PHONE_STAMPS.slice(0, 3), { label: 'Booth A12', icon: Star, stamped: false }];

/** Mobile (< lg) compact preview: four mini 1:1 stamps + progress pill. */
export const MiniStampStrip: React.FC = () => (
  <div
    className="flex flex-wrap items-center gap-2 lg:hidden"
    aria-label={`${SHOWCASE_STAMPS_COLLECTED} of ${SHOWCASE_STAMPS_TOTAL} stamps collected, rank ${SHOWCASE_RANK}`}
  >
    <div className="flex items-center gap-1.5">
      {STRIP_STAMPS.map((s) => {
        const Icon = s.stamped ? s.icon : Lock;
        return (
          // 32x32 1:1 mini stamp badge. The flame / line scales are theme-adaptive
          // (bright on the dark skies, deep ink on pale tint in Morning Haze).
          <span
            key={s.label}
            title={s.stamped ? `${s.label} (stamped)` : `${s.label} (locked)`}
            className={`landing-mini-stamp flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border-2 ${
              s.stamped
                ? 'border-flame-400 bg-flame-500/20 text-flame-200'
                : 'border-dashed border-line-strong bg-raised text-ink-soft'
            }`}
          >
            <Icon className="h-4 w-4" strokeWidth={2.25} aria-hidden="true" />
          </span>
        );
      })}
    </div>
    <span className="landing-eyebrow whitespace-nowrap rounded-full px-2 py-1 text-[11px] font-semibold tabular-nums min-[380px]:px-2.5 min-[380px]:text-xs">
      {SHOWCASE_STAMPS_COLLECTED}/{SHOWCASE_STAMPS_TOTAL} Stamps · Rank {SHOWCASE_RANK}
    </span>
  </div>
);
