import React from 'react';
import { Gift } from 'lucide-react';
import type { EventBooth } from '../../../types/types';
import { SupporterList } from '../../sales/components/SupporterList';
import { useSupporterBoard } from '../../sales/useSupporterBoard';

/** Who gets a thank-you, for the helper handing them out: no amounts, settings or export. */
export const CashierPerksPanel: React.FC<{ booth: EventBooth; refreshToken: number }> = ({ booth, refreshToken }) => {
  const { supporters, error, savingUserId, changePerk } = useSupporterBoard(booth.id, 'event', refreshToken);
  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-line bg-surface p-4 sm:p-5">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-ink">
          <Gift className="h-5 w-5 shrink-0 text-gold-ink" aria-hidden="true" />
          Supporter Perks
        </h2>
        <p className="mt-0.5 text-xs text-ink-muted">
          Tick <strong className="font-semibold text-ink">Perk Claimed</strong> once a supporter has their thank-you,
          and leave a note if the owner should know something.
        </p>
      </div>
      {error && (
        <div role="alert" className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
          {error}
        </div>
      )}
      <SupporterList
        scope="event"
        supporters={supporters}
        tiers={[]}
        failed={error !== null}
        savingUserId={savingUserId}
        onPerkChange={changePerk}
      />
    </div>
  );
};
