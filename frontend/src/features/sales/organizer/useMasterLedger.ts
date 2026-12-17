import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../../../context/AppContext';
import { buildBoothMap } from '../../../lib/booths';
import type { AdminFeedback } from '../../events/pages/admin/adminFeedback';
import { ledgerApi } from '../ledgerApi';
import { LEDGER_DEFAULT_LIMIT, type LedgerEntry } from '../salesContracts';
import { UNCLAIMED_LABEL, WALK_UP_LABEL } from '../walkUp';

function csvEscape(value: string | number | boolean | null | undefined): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Master Dual-IDR Ledger: server-paginated rows (GET /api/organizer/ledger,
 * keyset cursor) plus the full CSV export of the local dataset.
 */
export function useMasterLedger({ feedback }: { feedback: AdminFeedback }) {
  const { dataset: liveDataset } = useApp();
  const showToast = feedback.toast;
  // Master Ledger Filters
  const [ledgerEventFilter, setLedgerEventFilter] = useState<string>('ALL');
  const [ledgerStatusFilter, setLedgerStatusFilter] = useState<
    'all' | 'completed' | 'voided' | 'flagged'
  >('all');
  const [ledgerSearch, setLedgerSearch] = useState('');
  // Server-paginated ledger view (GET /api/organizer/ledger, keyset cursor).
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [ledgerCursor, setLedgerCursor] = useState<string | null>(null);
  const [ledgerHasMore, setLedgerHasMore] = useState(false);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerError, setLedgerError] = useState<string | null>(null);
  const [ledgerQuery, setLedgerQuery] = useState('');

  const userMap = useMemo(
    () => new Map(liveDataset.users.map((u) => [u.id, u])),
    [liveDataset.users]
  );

  // tenant_events.id -> booth joined with its brand
  const boothMap = useMemo(() => buildBoothMap(liveDataset), [liveDataset]);

  const masterLedgerRows = useMemo(() => {
    const q = ledgerSearch.trim().toLowerCase();
    const eventMap = new Map(liveDataset.events.map((e) => [e.id, e]));
    const participantMap = new Map(liveDataset.event_participants.map((p) => [p.id, p]));

    return liveDataset.transactions
      .filter((tx) => {
        if (ledgerEventFilter !== 'ALL' && tx.event_id !== ledgerEventFilter) {
          return false;
        }
        if (ledgerStatusFilter === 'completed' && tx.status !== 'completed') return false;
        if (ledgerStatusFilter === 'voided' && tx.status !== 'voided') return false;
        if (ledgerStatusFilter === 'flagged' && !tx.is_flagged) return false;
        return true;
      })
      .map((tx) => {
        const ev = eventMap.get(tx.event_id);
        const booth = boothMap.get(tx.tenant_event_id);
        const part = tx.participant_id ? participantMap.get(tx.participant_id) : undefined;
        const buyer = part ? userMap.get(part.user_id) : undefined;
        const isWalkUp = tx.participant_id === null;
        return {
          tx,
          eventName: ev?.name ?? 'Event',
          boothNumber: booth?.booth_number ?? '-',
          boothName: booth?.brand_name ?? 'Booth',
          itemsLabel: tx.items
            .map((line) => `${line.quantity}x ${line.item_name_snapshot} @ ${line.unit_price_idr}`)
            .join('; '),
          buyerUsername: isWalkUp ? WALK_UP_LABEL : buyer?.username ?? 'Visitor',
          buyerQr: isWalkUp ? UNCLAIMED_LABEL : part?.qr_code ?? '-',
        };
      })
      .filter((row) => {
        if (!q) return true;
        return (
          row.buyerUsername.toLowerCase().includes(q) ||
          row.buyerQr.toLowerCase().includes(q) ||
          row.boothName.toLowerCase().includes(q) ||
          row.boothNumber.toLowerCase().includes(q) ||
          row.eventName.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => Date.parse(b.tx.created_at) - Date.parse(a.tx.created_at));
  }, [
    liveDataset.transactions,
    liveDataset.events,
    liveDataset.tenants,
    liveDataset.event_participants,
    ledgerEventFilter,
    ledgerStatusFilter,
    ledgerSearch,
    userMap,
  ]);

  // Debounce typing so each keystroke is not a request.
  useEffect(() => {
    const id = window.setTimeout(() => setLedgerQuery(ledgerSearch.trim()), 250);
    return () => window.clearTimeout(id);
  }, [ledgerSearch]);

  const ledgerLoadedCount = ledgerEntries.length;
  const ledgerLoadedCountRef = React.useRef(ledgerLoadedCount);
  ledgerLoadedCountRef.current = ledgerLoadedCount;
  const ledgerFilterKey = `${ledgerEventFilter}|${ledgerStatusFilter}|${ledgerQuery}`;
  const ledgerFilterKeyRef = React.useRef(ledgerFilterKey);

  // First page on filter change; on data changes (sale, void, flag dismissed)
  // re-read everything already shown so "Load more" progress is kept.
  useEffect(() => {
    const filtersChanged = ledgerFilterKeyRef.current !== ledgerFilterKey;
    ledgerFilterKeyRef.current = ledgerFilterKey;
    const limit = filtersChanged
      ? LEDGER_DEFAULT_LIMIT
      : Math.min(100, Math.max(LEDGER_DEFAULT_LIMIT, ledgerLoadedCountRef.current));
    let active = true;
    setLedgerLoading(true);
    void ledgerApi
      .getMasterLedger({
        eventId: ledgerEventFilter === 'ALL' ? null : ledgerEventFilter,
        status: ledgerStatusFilter,
        q: ledgerQuery,
        limit,
      })
      .then((page) => {
        if (!active) return;
        setLedgerEntries(page.entries);
        setLedgerTotal(page.total_count);
        setLedgerCursor(page.next_cursor);
        setLedgerHasMore(page.has_more);
        setLedgerError(null);
      })
      .catch((err: unknown) => {
        if (active) setLedgerError(err instanceof Error ? err.message : 'Could not load the ledger.');
      })
      .finally(() => {
        if (active) setLedgerLoading(false);
      });
    return () => {
      active = false;
    };
  }, [ledgerFilterKey, ledgerEventFilter, ledgerStatusFilter, ledgerQuery, liveDataset.transactions]);

  const loadMoreLedger = async () => {
    if (!ledgerCursor || ledgerLoading) return;
    setLedgerLoading(true);
    try {
      const page = await ledgerApi.getMasterLedger({
        eventId: ledgerEventFilter === 'ALL' ? null : ledgerEventFilter,
        status: ledgerStatusFilter,
        q: ledgerQuery,
        cursor: ledgerCursor,
      });
      setLedgerEntries((prev) => {
        const seen = new Set(prev.map((e) => e.transaction.id));
        return [...prev, ...page.entries.filter((e) => !seen.has(e.transaction.id))];
      });
      setLedgerTotal(page.total_count);
      setLedgerCursor(page.next_cursor);
      setLedgerHasMore(page.has_more);
      setLedgerError(null);
    } catch (err) {
      setLedgerError(err instanceof Error ? err.message : 'Could not load more ledger rows.');
    } finally {
      setLedgerLoading(false);
    }
  };

  const ledgerPageRows = ledgerEntries.map((entry) => ({
    tx: entry.transaction,
    eventName: entry.event_name,
    boothNumber: entry.booth_number,
    boothName: entry.brand_name,
    buyerUsername: entry.visitor_username,
    buyerQr: entry.visitor_qr,
  }));

  const handleExportMasterLedgerCsv = () => {
    const headers = [
      'transaction_id',
      'event_name',
      'created_at',
      'booth_number',
      'booth_name',
      'buyer_username',
      'buyer_qr_code',
      'actual_amount_idr',
      'leaderboard_amount_idr',
      'multiplier_applied',
      'hit_hidden_bounty',
      'hidden_bounty_bonus_idr',
      'status',
      'is_flagged',
      'flag_reason',
      'items',
    ];

    const csvLines = [
      headers.join(','),
      ...masterLedgerRows.map((row) =>
        [
          row.tx.id,
          row.eventName,
          row.tx.created_at,
          row.boothNumber,
          row.boothName,
          row.buyerUsername,
          row.buyerQr,
          row.tx.actual_amount_idr,
          row.tx.leaderboard_amount_idr,
          row.tx.multiplier_applied,
          row.tx.hit_hidden_bounty,
          row.tx.hidden_bounty_bonus_idr,
          row.tx.status,
          row.tx.is_flagged,
          row.tx.flag_reason ?? '',
          row.itemsLabel,
        ]
          .map(csvEscape)
          .join(',')
      ),
    ];

    const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `rallypos-master-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast(`Exported ${masterLedgerRows.length} Dual-IDR ledger row(s) to CSV.`);
  };

  return {
    ledgerEventFilter, setLedgerEventFilter, ledgerStatusFilter, setLedgerStatusFilter,
    ledgerSearch, setLedgerSearch, ledgerEntries, ledgerTotal, ledgerHasMore, ledgerLoading, ledgerError,
    ledgerPageRows, loadMoreLedger, handleExportMasterLedgerCsv,
  };
}

export type MasterLedger = ReturnType<typeof useMasterLedger>;
