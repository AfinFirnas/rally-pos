/**
 * Organizer sales oversight: the Master Dual-IDR Ledger and flagged sales
 * (backend/app/sales/routes/ledger.py), with Demo Mode fallbacks.
 */
import { requestWithFallback } from '../../services/api/http';
import { loadLocalDataset, mutateLocalDataset, normalizeTransaction } from '../../services/api/localStore';
import { buildLocalLedgerPage } from './demoLedger';
import { LEDGER_DEFAULT_LIMIT, type LedgerPageResponse, type LedgerQuery } from './salesContracts';
import type { Transaction } from '../../types/types';

export const ledgerApi = {
  /**
   * Organizer Master Dual-IDR Ledger, newest first, keyset-paginated
   * (GET /api/organizer/ledger). Pass `next_cursor` back as `cursor` to load
   * the next page; Demo Mode pages the local dataset the same way.
   */
  async getMasterLedger(query: LedgerQuery = {}): Promise<LedgerPageResponse> {
    const limit = Math.max(1, Math.min(100, query.limit ?? LEDGER_DEFAULT_LIMIT));
    const status = query.status ?? 'all';
    const params = new URLSearchParams({ limit: String(limit), status });
    if (query.eventId) params.set('event_id', query.eventId);
    if (query.q?.trim()) params.set('q', query.q.trim());
    if (query.cursor) params.set('cursor', query.cursor);

    const response = await requestWithFallback<LedgerPageResponse>(
      `/api/organizer/ledger?${params.toString()}`,
      { method: 'GET' },
      () => buildLocalLedgerPage(loadLocalDataset(), { ...query, limit, status })
    );
    return {
      ...response,
      entries: response.entries.map((entry) => ({
        ...entry,
        transaction: normalizeTransaction(entry.transaction),
      })),
    };
  },

  async dismissTransactionFlag(
    transactionId: string
  ): Promise<{ transaction: Transaction }> {
    return requestWithFallback<{ transaction: Transaction }>(
      `/api/organizer/transactions/${encodeURIComponent(transactionId)}/dismiss-flag`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
      () =>
        mutateLocalDataset((prev) => {
          let updated: Transaction | null = null;
          const transactions = prev.transactions.map((tx) => {
            if (tx.id !== transactionId) return tx;
            updated = { ...tx, is_flagged: false };
            return updated;
          });
          if (!updated) throw new Error('Transaction not found.');
          return {
            next: { ...prev, transactions },
            result: { transaction: updated },
          };
        })
    );
  },
};
