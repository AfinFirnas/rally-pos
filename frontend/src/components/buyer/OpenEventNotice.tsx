import React from 'react';
import { BadgeCheck, ShoppingBag } from 'lucide-react';

/**
 * Under the User QR at an open event: how to join without a ticket code, and
 * the optional ticket check-in for the Verified Attendee badge.
 */
export const OpenEventNotice: React.FC<{
  joined: boolean;
  verified: boolean;
  onAddTicket: () => void;
}> = ({ joined, verified, onAddTicket }) => {
  if (joined && verified) return null;
  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-line bg-surface/95 p-4 sm:flex-row sm:items-center sm:justify-between">
      {joined ? (
        <p className="text-xs text-ink-muted">
          You&rsquo;re in. A ticket is optional here and never changes your rank.
        </p>
      ) : (
        <div className="flex min-w-0 items-start gap-3">
          <ShoppingBag className="mt-0.5 h-5 w-5 shrink-0 text-brand-highlight" aria-hidden="true" />
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-ink">No ticket code needed</h2>
            <p className="mt-0.5 text-xs text-ink-muted">
              Show this QR when you pay at a booth, or scan the booth&rsquo;s Claim QR afterwards. Your first
              purchase adds you to the stamp rally and the leaderboards.
            </p>
          </div>
        </div>
      )}
      <button
        type="button"
        onClick={onAddTicket}
        className="tm-btn-ghost min-h-[44px] shrink-0 gap-1.5 px-3.5 text-xs"
      >
        <BadgeCheck className="h-4 w-4" aria-hidden="true" />
        Have a ticket? Get verified
      </button>
    </section>
  );
};
