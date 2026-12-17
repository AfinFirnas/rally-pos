import React from 'react';
import { BookOpen, Flame, Gift, Keyboard, Snowflake, Stamp } from 'lucide-react';
import { ModalShell } from './ModalShell';
import {
  DEFAULT_COLD_BOOTH_MULTIPLIER,
  DEFAULT_COOLDOWN_SECONDS,
  DEFAULT_HIDDEN_BOUNTY_BONUS_IDR,
  DEFAULT_STREAK_DISTINCT_BOOTHS,
  DEFAULT_STREAK_DURATION_MINUTES,
  DEFAULT_STREAK_MULTIPLIER,
  DEFAULT_STREAK_WINDOW_MINUTES,
  formatIdr,
} from '../features/sales/ledgerEngine';

interface RallyGuideModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const RuleCard: React.FC<{
  icon: React.ReactNode;
  title: string;
  accent?: 'gold' | 'brand' | 'neutral';
  children: React.ReactNode;
}> = ({ icon, title, accent = 'neutral', children }) => (
  <section
    className={`rounded-xl border border-line bg-surface p-3.5 ${
      accent === 'gold' ? 'border-l-[3px] border-l-gold' : accent === 'brand' ? 'border-l-[3px] border-l-brand' : ''
    }`}
  >
    <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
      <span className={accent === 'gold' ? 'text-gold-ink' : accent === 'brand' ? 'text-brand-highlight' : 'text-ink-muted'}>
        {icon}
      </span>
      {title}
    </h3>
    <div className="mt-1.5 text-xs leading-relaxed text-ink-muted">{children}</div>
  </section>
);

const Kbd: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <kbd className="inline-flex min-w-[1.75rem] items-center justify-center rounded-md border border-line-strong bg-raised px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink">
    {children}
  </kbd>
);

const streakMultiplier = `${DEFAULT_STREAK_MULTIPLIER}x`;

/** Quick reference for how stamps and leaderboard bonuses work, plus shortcuts. */
export const RallyGuideModal: React.FC<RallyGuideModalProps> = ({ isOpen, onClose }) => (
  <ModalShell
    isOpen={isOpen}
    onClose={onClose}
    title="Rally Guide & Shortcuts"
    subtitle="Bonuses change your leaderboard score only, never the price you pay."
    icon={<BookOpen className="h-4 w-4" />}
    widthClass="max-w-lg"
  >
    <div className="space-y-2.5">
      <RuleCard icon={<Stamp className="h-4 w-4" />} title="Stamp Rally" accent="brand">
        Each booth stamps your pass once, on a purchase that meets the event&apos;s minimum spend
        (set per event by the organizer, commonly {formatIdr(20_000)}). The same booth can&apos;t
        charge you again for {DEFAULT_COOLDOWN_SECONDS / 60} minutes.
      </RuleCard>

      <RuleCard icon={<Flame className="h-4 w-4" />} title={`Speedrunner Streak · ${streakMultiplier}`}>
        Buy at {DEFAULT_STREAK_DISTINCT_BOOTHS} different booths within {DEFAULT_STREAK_WINDOW_MINUTES}{' '}
        minutes to start a streak. For the next {DEFAULT_STREAK_DURATION_MINUTES} minutes every purchase
        scores {streakMultiplier}.
      </RuleCard>

      <RuleCard icon={<Snowflake className="h-4 w-4" />} title="Gold Cold-Booth Boost" accent="gold">
        Organizers boost quiet booths for a limited time (usually {DEFAULT_COLD_BOOTH_MULTIPLIER}x). Look
        for the gold <span className="font-semibold text-gold-ink">Gold Boost</span> pill. It stacks with
        your streak.
      </RuleCard>

      <RuleCard icon={<Gift className="h-4 w-4" />} title="Hidden Bounties" accent="gold">
        A few booths secretly carry a bounty that moves around during the event. Buying there adds a flat
        bonus to your score (default {formatIdr(DEFAULT_HIDDEN_BOUNTY_BONUS_IDR)}) and the booth&apos;s POS
        plays a fanfare.
      </RuleCard>

      <section className="rounded-xl border border-line bg-recess p-3.5">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
          <Keyboard className="h-4 w-4 text-ink-muted" />
          Shortcuts
        </h3>
        <dl className="mt-2 grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 text-xs text-ink-muted">
          <dt><Kbd>Esc</Kbd></dt>
          <dd>Close menus and dialogs; on the POS, clear the keypad draft</dd>
          <dt><Kbd>0–9</Kbd></dt>
          <dd>POS: type a custom amount (opens the Keypad)</dd>
          <dt><Kbd>⌫</Kbd></dt>
          <dd>POS: delete the last digit</dd>
          <dt><Kbd>Enter</Kbd></dt>
          <dd>POS: add the draft to the cart, or start the charge</dd>
        </dl>
      </section>
    </div>
  </ModalShell>
);
