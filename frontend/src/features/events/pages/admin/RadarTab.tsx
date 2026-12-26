import React, { useMemo } from 'react';
import { Flame, Radar, Ticket, Zap } from 'lucide-react';
import { formatEventClock } from '../../../sales/boothAnalytics';
import { formatIdr } from '../../../sales/ledgerEngine';
import { useDeadlineClock, useNow } from '../../../../lib/useNow';
import { isBountiesEnabled } from '../../../../lib/bounties';
import type { Event } from '../../../../types/types';
import { isColdBooth, type RadarRow } from '../../floorTraffic';
import type { BountyTools } from './useBounties';
import { useFloorTraffic } from './useFloorTraffic';

/** Minutes left, updated on its own so the table does not re-render every second. */
const MinutesLeft: React.FC<{ endsAtMs: number }> = ({ endsAtMs }) => (
  <>{Math.ceil(Math.max(0, endsAtMs - useNow()) / 60_000)}m left</>
);

/** Unique visitors, or the mark of a booth that has not sold anything yet. */
const TrafficBadge: React.FC<{ row: RadarRow }> = ({ row }) => {
  const badge = 'inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 font-mono font-bold';
  if (isColdBooth(row)) {
    return <span className={`${badge} bg-danger-500/20 text-danger-300`}>0 sales · Cold</span>;
  }
  return (
    <span
      className={`${badge} ${
        row.unique_buyers <= 2 ? 'bg-danger-500/20 text-danger-300' : 'bg-success-500/15 text-success-300'
      }`}
    >
      {row.unique_buyers} {row.unique_buyers === 1 ? 'visitor' : 'visitors'}
    </span>
  );
};

/** Floor Traffic Radar: quietest booths first. With bounties on, also the 30-minute Cold-Booth Bounty switch. */
export const RadarTab: React.FC<{ selectedEvent: Event; bounties: BountyTools; onOpenTickets: () => void }> = ({
  selectedEvent,
  bounties,
  onOpenTickets,
}) => {
  const {
    selectedColdBoothIds, toggleColdBoothSelection, handleActivateColdBounty, handleClearColdBounty,
  } = bounties;
  const bountiesOn = isBountiesEnabled();
  const { rows, stale } = useFloorTraffic(selectedEvent.id);
  const organizerBooths = rows.filter((row) => row.is_organizer_booth);
  const nowMs = useDeadlineClock(
    useMemo(
      () =>
        rows.flatMap(({ booth }) =>
          booth?.cold_bounty_expires_at ? [Date.parse(booth.cold_bounty_expires_at)] : []
        ),
      [rows]
    )
  );

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-line bg-surface p-6 shadow-md">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
              <Radar className="h-5 w-5 text-warning-400" />
              Floor Traffic Radar &mdash; {selectedEvent.name}
            </h2>
            <p className="mt-1 text-xs text-ink-muted">
              Every registered booth, sorted from lowest to highest unique visitors.
              {bountiesOn &&
                ' Select up to 3 quiet booths to launch a 30-minute Gold Cold-Booth Bounty: they are announced and highlighted in every passport. It doesn’t change the leaderboard.'}
            </p>
            {bountiesOn && organizerBooths.length > 0 && (
              <p className="mt-1 text-[11px] text-ink-dim">
                Organizer booths are excluded from boosts and bounties:{' '}
                {organizerBooths.map((b) => `${b.booth_number} ${b.brand_name}`).join(', ')}.
              </p>
            )}
            {stale && (
              <p role="status" className="mt-1 text-[11px] font-semibold text-warning-300">
                Could not update the sales. These are the last known numbers.
              </p>
            )}
          </div>

          {bountiesOn && (
            <button
              type="button"
              disabled={selectedColdBoothIds.length === 0}
              onClick={() => void handleActivateColdBounty()}
              className="tm-disabled inline-flex items-center gap-1.5 rounded-xl bg-warning-500 px-4 py-2 text-xs font-bold text-on-gold transition-colors hover:bg-warning-400"
            >
              <Zap className="h-4 w-4" />
              Trigger 30m Gold Bounty ({selectedColdBoothIds.length}/3)
            </button>
          )}
        </div>

        {rows.length === 0 ? (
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
                {bountiesOn && <th className="py-2.5 pr-3">Select</th>}
                <th className="py-2.5 pr-3">Booth</th>
                <th className="py-2.5 pr-3">Total Visitors</th>
                <th className="py-2.5 pr-3">Real Sales (IDR)</th>
                {bountiesOn && (
                  <>
                    <th className="py-2.5 pr-3">Cold-Booth Bounty Status</th>
                    <th className="py-2.5 text-right">Action</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-line/80">
              {rows.map((row) => {
                const boothId = row.tenant_event_id;
                const coldEndsAt = row.booth?.cold_bounty_expires_at
                  ? Date.parse(row.booth.cold_bounty_expires_at)
                  : null;
                const isColdActive =
                  Boolean(row.booth?.is_cold_bounty) && (coldEndsAt === null || coldEndsAt > nowMs);

                return (
                  <tr key={boothId} className="hover:bg-recess/50">
                    {bountiesOn && (
                      <td className="py-3 pr-3">
                        {!row.is_organizer_booth && (
                          <input
                            type="checkbox"
                            checked={selectedColdBoothIds.includes(boothId)}
                            onChange={() => toggleColdBoothSelection(boothId)}
                            className="h-4 w-4 rounded border-line-strong bg-recess text-warning-500"
                            aria-label={`Select ${row.brand_name}`}
                          />
                        )}
                      </td>
                    )}
                    <td className="py-3 pr-3">
                      <span className="mr-2 inline-block whitespace-nowrap rounded bg-raised px-1.5 py-0.5 font-mono font-bold text-brand-highlight">
                        {row.booth_number}
                      </span>
                      <span className="font-semibold text-ink">{row.brand_name}</span>
                      {row.is_organizer_booth && (
                        <span className="mt-1 block text-[11px] text-ink-dim">Organizer booth</span>
                      )}
                    </td>
                    <td className="py-3 pr-3">
                      <TrafficBadge row={row} />
                    </td>
                    <td className="whitespace-nowrap py-3 pr-3">
                      <span className="block font-mono font-semibold text-ink">{formatIdr(row.total_revenue_idr)}</span>
                      <span className="text-[11px] text-ink-dim">
                        {row.last_sale_at === null
                          ? 'No sales yet'
                          : `${row.order_count} ${row.order_count === 1 ? 'sale' : 'sales'} · last ${formatEventClock(
                              row.last_sale_at
                            )}`}
                      </span>
                    </td>
                    {bountiesOn && (
                      <>
                        <td className="py-3 pr-3">
                          {isColdActive ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-warning-400/50 bg-warning-500/15 px-2.5 py-0.5 font-bold text-warning-300">
                              <Flame className="h-3 w-3" />
                              Gold Spotlight
                              {coldEndsAt !== null && (
                                <span>
                                  (<MinutesLeft endsAtMs={coldEndsAt} />)
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="text-ink-dim">Off</span>
                          )}
                        </td>
                        <td className="py-3 text-right">
                          {isColdActive && (
                            <button
                              type="button"
                              onClick={() => void handleClearColdBounty(boothId)}
                              className="rounded-lg border border-line-strong px-2.5 py-1 text-[11px] font-semibold text-ink-soft hover:bg-raised"
                            >
                              Stop Spotlight
                            </button>
                          )}
                        </td>
                      </>
                    )}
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
