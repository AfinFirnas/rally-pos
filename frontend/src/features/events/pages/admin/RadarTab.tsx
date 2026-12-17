import React, { useEffect, useState } from 'react';
import { Flame, Radar, Ticket, Zap } from 'lucide-react';
import { formatIdr } from '../../../sales/ledgerEngine';
import type { Event } from '../../../../types/types';
import type { BountyTools } from './useBounties';

/** Floor Traffic Radar: quietest booths first, with the 30-minute Cold-Booth Bounty switch. */
export const RadarTab: React.FC<{ selectedEvent: Event; bounties: BountyTools; onOpenTickets: () => void }> = ({
  selectedEvent,
  bounties,
  onOpenTickets,
}) => {
  const {
    radarBooths, organizerBooths, selectedColdBoothIds, coldMultiplierInput, setColdMultiplierInput,
    toggleColdBoothSelection, handleActivateColdBounty, handleClearColdBounty,
  } = bounties;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-line bg-surface/95 p-6 shadow-xl">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
              <Radar className="h-5 w-5 text-warning-400" />
              Floor Traffic Radar &mdash; {selectedEvent.name}
            </h2>
            <p className="mt-1 text-xs text-ink-muted">
              Sorted from lowest to highest unique visitors. Select up to 3 quiet booths to
              launch a 30-minute Gold Cold-Booth Bounty.
            </p>
            {organizerBooths.length > 0 && (
              <p className="mt-1 text-[11px] text-ink-dim">
                Organizer booths are excluded from boosts and bounties:{' '}
                {organizerBooths.map((b) => `${b.booth_number} ${b.brand_name}`).join(', ')}.
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 rounded-xl border border-line-strong bg-recess px-3 py-1.5 text-xs">
              <span className="text-ink-muted">Boost:</span>
              <input
                type="number"
                step="0.05"
                min="1.10"
                max="3.00"
                value={coldMultiplierInput}
                onChange={(e) => setColdMultiplierInput(e.target.value)}
                className="w-14 bg-transparent font-mono font-bold text-warning-300 focus:outline-none"
              />
              <span className="text-ink-muted">x</span>
            </div>

            <button
              type="button"
              disabled={selectedColdBoothIds.length === 0}
              onClick={() => void handleActivateColdBounty()}
              className="tm-disabled inline-flex items-center gap-1.5 rounded-xl bg-warning-500 px-4 py-2 text-xs font-bold text-on-gold shadow-lg shadow-warning-500/20 transition hover:bg-warning-400"
            >
              <Zap className="h-4 w-4" />
              Trigger 30m Gold Bounty ({selectedColdBoothIds.length}/3)
            </button>
          </div>
        </div>

        {radarBooths.length === 0 ? (
          <div className="mt-5 flex flex-col items-center rounded-xl border border-dashed border-line bg-recess/60 px-4 py-10 text-center">
            <Radar className="h-8 w-8 text-ink-dim" aria-hidden="true" />
            <p className="mt-2 text-sm font-semibold text-ink">No tenant booths yet</p>
            <p className="mt-1 max-w-md text-xs text-ink-muted">
              Booths appear here once tenants check in to {selectedEvent.name} with a Booth
              Event Ticket Code. Generate codes in the Event Ticket Codes tab, or switch
              &ldquo;Managing Event&rdquo; above.
            </p>
            <button
              type="button"
              onClick={onOpenTickets}
              className="tm-btn-secondary mt-4 min-h-[40px] px-4 py-2 text-xs"
            >
              <Ticket className="h-4 w-4" aria-hidden="true" />
              Open Event Ticket Codes
            </button>
          </div>
        ) : (
        <div className="mt-5 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-line text-[11px] uppercase tracking-wider text-ink-muted">
                <th className="py-2.5 pr-3">Select</th>
                <th className="py-2.5 pr-3">Booth</th>
                <th className="py-2.5 pr-3">Total Visitors</th>
                <th className="py-2.5 pr-3">Real Sales (IDR)</th>
                <th className="py-2.5 pr-3">Cold-Booth Bounty Status</th>
                <th className="py-2.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/80">
              {radarBooths.map((booth) => {
                const checked = selectedColdBoothIds.includes(booth.id);
                const coldRemainingMs = booth.cold_bounty_expires_at
                  ? Math.max(0, Date.parse(booth.cold_bounty_expires_at) - nowMs)
                  : 0;
                const isColdActive =
                  booth.is_cold_bounty &&
                  (!booth.cold_bounty_expires_at || coldRemainingMs > 0);

                return (
                  <tr key={booth.id} className="hover:bg-recess/50">
                    <td className="py-3 pr-3">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleColdBoothSelection(booth.id)}
                        className="h-4 w-4 rounded border-line-strong bg-recess text-warning-500"
                        aria-label={`Select ${booth.brand_name}`}
                      />
                    </td>
                    <td className="py-3 pr-3">
                      <span className="mr-2 rounded bg-raised px-1.5 py-0.5 font-mono font-bold text-brand-highlight">
                        {booth.booth_number}
                      </span>
                      <span className="font-semibold text-ink">{booth.brand_name}</span>
                    </td>
                    <td className="py-3 pr-3">
                      <span
                        className={`rounded-full px-2.5 py-0.5 font-mono font-bold ${
                          booth.total_buyers <= 2
                            ? 'bg-danger-500/20 text-danger-300'
                            : 'bg-success-500/15 text-success-300'
                        }`}
                      >
                        {booth.total_buyers} {booth.total_buyers === 1 ? 'visitor' : 'visitors'}
                      </span>
                    </td>
                    <td className="py-3 pr-3 font-mono font-semibold text-ink">
                      {formatIdr(booth.event_sales_idr)}
                    </td>
                    <td className="py-3 pr-3">
                      {isColdActive ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-warning-400/50 bg-warning-500/15 px-2.5 py-0.5 font-bold text-warning-300">
                          <Flame className="h-3 w-3" />
                          {booth.cold_bounty_multiplier ?? selectedEvent.cold_bounty_multiplier}x Gold (
                          {Math.ceil(coldRemainingMs / 60_000)}m left)
                        </span>
                      ) : (
                        <span className="text-ink-dim">Standard 1.0x</span>
                      )}
                    </td>
                    <td className="py-3 text-right">
                      {isColdActive && (
                        <button
                          type="button"
                          onClick={() => void handleClearColdBounty(booth.id)}
                          className="rounded-lg border border-line-strong px-2.5 py-1 text-[11px] font-semibold text-ink-soft hover:bg-raised"
                        >
                          Stop Boost
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        )}
      </div>
    </div>
  );
};
