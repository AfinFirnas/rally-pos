import React, { useState } from 'react';
import { CheckCircle2, Circle, Loader2, Pencil } from 'lucide-react';
import { UserAvatar } from '../../../components/UserAvatar';
import { getPodiumStyles, getPodiumTint } from '../../../components/event/leaderboardUtils';
import type { SupporterTier } from '../../../types/types';
import { TierBadge } from '../../fanmeet/components/TierBadge';
import { formatIdr } from '../ledgerEngine';
import {
  PERK_NOTE_MAX_LENGTH,
  type BoothSupporter,
  type SupporterScope,
  type UpdateSupporterPerkRequest,
} from '../supporterContracts';

interface SupporterListProps {
  scope: SupporterScope;
  /** null while loading. */
  supporters: readonly BoothSupporter[] | null;
  tiers: readonly SupporterTier[];
  /** Loading ended with an error, which is shown elsewhere. */
  failed: boolean;
  savingUserId: string | null;
  onPerkChange: (userId: string, change: UpdateSupporterPerkRequest) => Promise<boolean>;
}

/** The ranked supporters with their perk and note; in Cashier Mode without any totals. */
export const SupporterList: React.FC<SupporterListProps> = ({
  scope,
  supporters,
  tiers,
  failed,
  savingUserId,
  onPerkChange,
}) => {
  if (supporters === null) {
    return failed ? null : (
      <p
        role="status"
        className="flex items-center justify-center gap-2 rounded-2xl border border-line bg-surface py-12 text-sm text-ink-muted"
      >
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Loading supporters...
      </p>
    );
  }
  if (supporters.length === 0) {
    return (
      <div className="rounded-2xl border border-line bg-surface px-4 py-12 text-center">
        <p className="text-sm font-semibold text-ink">No supporters yet</p>
        <p className="mx-auto mt-1 max-w-sm text-xs text-ink-muted">
          Visitors appear here once you scan their QR at checkout or they claim a walk-up receipt.
        </p>
      </div>
    );
  }
  return (
    <ol className="space-y-2">
      {supporters.map((supporter) => (
        <SupporterRow
          // The note editor belongs to one board: reset it when the scope changes.
          key={`${scope}-${supporter.user_id}`}
          supporter={supporter}
          tiers={tiers}
          saving={savingUserId === supporter.user_id}
          onPerkChange={(change) => onPerkChange(supporter.user_id, change)}
        />
      ))}
    </ol>
  );
};

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

const SupporterRow: React.FC<{
  supporter: BoothSupporter;
  tiers: readonly SupporterTier[];
  saving: boolean;
  onPerkChange: (change: UpdateSupporterPerkRequest) => Promise<boolean>;
}> = ({ supporter, tiers, saving, onPerkChange }) => {
  const [noteDraft, setNoteDraft] = useState<string | null>(null);
  const podium = supporter.rank <= 3 ? getPodiumStyles(supporter.rank) : null;

  const saveNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (await onPerkChange({ perk_note: (noteDraft ?? '').trim() })) setNoteDraft(null);
  };

  return (
    <li className={`contain-item rounded-2xl border bg-surface p-3 sm:px-4 ${getPodiumTint(supporter.rank)}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <span
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold tabular-nums ${
            podium ? podium.medal : 'border border-line bg-raised text-ink-muted'
          }`}
        >
          #{supporter.rank}
        </span>
        <UserAvatar
          name={supporter.display_name}
          src={supporter.avatar_url}
          className="h-9 w-9 rounded-full border border-line-strong"
          initialClassName="text-sm"
        />
        <div className="min-w-0 flex-1">
          {/* On phones the badge goes below: next to it, a long tier name would leave no room for the visitor's. */}
          <div className="flex min-w-0 flex-col items-start gap-1 sm:flex-row sm:items-center sm:gap-2">
            <p className="max-w-full truncate text-sm font-semibold text-ink">{supporter.display_name}</p>
            <TierBadge tier={supporter.tier} tiers={tiers} />
          </div>
          <p className="mt-0.5 text-[11px] text-ink-muted tabular-nums">
            {supporter.transaction_count !== null && supporter.items_count !== null && (
              <>
                {plural(supporter.transaction_count, 'order')} &middot; {plural(supporter.items_count, 'item')}
                <span className="hidden sm:inline"> &middot; </span>
              </>
            )}
            <span className={supporter.transaction_count === null ? undefined : 'hidden sm:inline'}>
              Last visit{' '}
              {new Date(supporter.last_visit_at).toLocaleDateString('id-ID', {
                day: 'numeric',
                month: 'short',
                year: 'numeric',
              })}
            </span>
          </p>
        </div>
        {supporter.total_spend_idr !== null && (
          <span
            className={`shrink-0 whitespace-nowrap text-sm font-semibold tabular-nums sm:text-base ${
              podium ? podium.amount : 'text-ink'
            }`}
          >
            {formatIdr(supporter.total_spend_idr)}
          </span>
        )}

        <div className="flex w-full items-center justify-between gap-2 lg:w-80">
          <button
            type="button"
            onClick={() => setNoteDraft((prev) => (prev === null ? supporter.perk_note ?? '' : null))}
            aria-expanded={noteDraft !== null}
            className="inline-flex min-h-[40px] min-w-0 items-center gap-1.5 rounded-lg px-1.5 text-xs text-ink-muted hover:text-ink"
            title={supporter.perk_note ?? undefined}
          >
            <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{supporter.perk_note ?? 'Add note'}</span>
          </button>
          <button
            type="button"
            role="checkbox"
            aria-checked={supporter.perk_claimed}
            aria-label={`Perk claimed by ${supporter.display_name}`}
            disabled={saving}
            onClick={() => void onPerkChange({ perk_claimed: !supporter.perk_claimed })}
            className={`inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-semibold transition disabled:opacity-60 ${
              supporter.perk_claimed
                ? 'border-transparent bg-accent-soft text-accent-strong'
                : 'border-line-strong text-ink-muted hover:text-ink'
            }`}
          >
            {supporter.perk_claimed ? (
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Circle className="h-4 w-4" aria-hidden="true" />
            )}
            Perk Claimed
          </button>
        </div>
      </div>

      {noteDraft !== null && (
        <form onSubmit={(e) => void saveNote(e)} className="mt-2.5 flex gap-2">
          <input
            type="text"
            autoFocus
            value={noteDraft}
            maxLength={PERK_NOTE_MAX_LENGTH}
            onChange={(e) => setNoteDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setNoteDraft(null);
            }}
            placeholder="e.g. Signed cheki, shoutout"
            aria-label={`Perk note for ${supporter.display_name}`}
            className="tm-input min-h-[40px] min-w-0 flex-1 px-3 text-xs"
          />
          <button type="submit" disabled={saving} className="tm-btn-primary tm-disabled min-h-[40px] px-4 text-xs">
            Save
          </button>
        </form>
      )}
    </li>
  );
};
