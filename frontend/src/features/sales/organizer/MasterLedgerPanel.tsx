import React from 'react';
import { Download, FileSpreadsheet, Search } from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import { TransactionItemsList } from '../components/TransactionItemsList';
import { formatIdr } from '../ledgerEngine';
import type { MasterLedger } from './useMasterLedger';

/** Searchable Master Dual-IDR Ledger with "Load more" paging and CSV export. */
export const MasterLedgerPanel: React.FC<{ ledger: MasterLedger }> = ({ ledger }) => {
  const { dataset: liveDataset } = useApp();
  const {
    ledgerEventFilter, setLedgerEventFilter, ledgerStatusFilter, setLedgerStatusFilter,
    ledgerSearch, setLedgerSearch, ledgerEntries, ledgerTotal, ledgerHasMore, ledgerLoading, ledgerError,
    ledgerPageRows, loadMoreLedger, handleExportMasterLedgerCsv,
  } = ledger;
  return (
    <section className="rounded-2xl border border-line bg-surface/95 p-6 shadow-xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
            <FileSpreadsheet className="h-5 w-5 text-success-400" />
            Master Dual-IDR Ledger ({ledgerTotal})
          </h2>
          <p className="mt-1 text-xs text-ink-muted">
            Full audit log comparing real <code>actual_amount_idr</code> vs boosted{' '}
            <code>leaderboard_amount_idr</code>.
          </p>
        </div>

        <button
          type="button"
          onClick={handleExportMasterLedgerCsv}
          className="inline-flex items-center gap-1.5 rounded-xl bg-success-600 px-4 py-2 text-xs font-bold text-on-brand hover:bg-success-500"
        >
          <Download className="h-4 w-4" />
          Export CSV
        </button>
      </div>

      <div className="mt-4 grid gap-2 sm:grid-cols-3">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-dim" />
          <input
            type="text"
            value={ledgerSearch}
            onChange={(e) => setLedgerSearch(e.target.value)}
            placeholder="Search visitor, QR, or booth..."
            className="w-full rounded-xl border border-line-strong bg-recess py-2 pl-8 pr-3 text-xs text-ink"
          />
        </div>
        <select
          value={ledgerEventFilter}
          onChange={(e) => setLedgerEventFilter(e.target.value)}
          className="rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
        >
          <option value="ALL">All Events (Active &amp; Archived)</option>
          {liveDataset.events.map((ev) => (
            <option key={ev.id} value={ev.id}>
              {ev.name}
            </option>
          ))}
        </select>
        <select
          value={ledgerStatusFilter}
          onChange={(e) =>
            setLedgerStatusFilter(
              e.target.value as 'all' | 'completed' | 'voided' | 'flagged'
            )
          }
          className="rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
        >
          <option value="all">All Statuses</option>
          <option value="completed">Completed Only</option>
          <option value="voided">Voided Only</option>
          <option value="flagged">Flagged Only</option>
        </select>
      </div>

      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-line text-[11px] uppercase tracking-wider text-ink-muted">
              <th className="py-2 pr-3">Time / Event</th>
              <th className="py-2 pr-3">Visitor</th>
              <th className="py-2 pr-3">Booth</th>
              <th className="py-2 pr-3">Actual IDR</th>
              <th className="py-2 pr-3">Leaderboard IDR</th>
              <th className="py-2">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line/70">
            {ledgerPageRows.map((row) => (
              <tr key={row.tx.id} className="hover:bg-recess/50">
                <td className="py-2.5 pr-3">
                  <p className="font-medium text-ink">{row.eventName}</p>
                  <p className="text-[11px] text-ink-muted">
                    {new Date(row.tx.created_at).toLocaleString('id-ID')}
                  </p>
                </td>
                <td className="py-2.5 pr-3">
                  <p className="font-semibold text-ink">{row.buyerUsername}</p>
                  <p className="font-mono text-[10px] text-brand-highlight">{row.buyerQr}</p>
                </td>
                <td className="py-2.5 pr-3">
                  <span className="font-mono text-[11px] text-ink-muted">
                    {row.boothNumber}
                  </span>{' '}
                  <span className="text-ink">{row.boothName}</span>
                  <TransactionItemsList
                    items={row.tx.items}
                    voided={row.tx.status === 'voided'}
                    className="mt-1 max-w-[16rem]"
                  />
                </td>
                <td className="py-2.5 pr-3 font-mono font-bold text-ink">
                  {formatIdr(row.tx.actual_amount_idr)}
                </td>
                <td className="py-2.5 pr-3 font-mono font-bold text-warning-300">
                  {formatIdr(row.tx.leaderboard_amount_idr)}
                  {row.tx.multiplier_applied > 1 && (
                    <span className="ml-1 text-[10px] text-success-300">
                      ({row.tx.multiplier_applied}x)
                    </span>
                  )}
                </td>
                <td className="py-2.5">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                      row.tx.status === 'voided'
                        ? 'bg-raised text-ink-muted'
                        : row.tx.is_flagged
                          ? 'bg-danger-500/20 text-danger-300'
                          : 'bg-success-500/15 text-success-300'
                    }`}
                  >
                    {row.tx.status === 'voided'
                      ? 'Voided'
                      : row.tx.is_flagged
                        ? 'Flagged'
                        : 'Completed'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
        <span aria-live="polite">
          {ledgerError ? (
            <span className="text-danger-300">{ledgerError}</span>
          ) : ledgerTotal === 0 ? (
            ledgerLoading ? 'Loading…' : 'No rows'
          ) : (
            `Showing ${ledgerEntries.length} of ${ledgerTotal}`
          )}
        </span>
        {ledgerHasMore && (
          <button
            type="button"
            disabled={ledgerLoading}
            onClick={() => void loadMoreLedger()}
            className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-line-strong px-3 py-1 font-semibold text-ink hover:bg-raised disabled:opacity-40"
            aria-label={`Load more ledger rows (${ledgerTotal - ledgerEntries.length} remaining)`}
          >
            {ledgerLoading ? 'Loading…' : 'Load more'}
          </button>
        )}
      </div>
    </section>
  );
};
