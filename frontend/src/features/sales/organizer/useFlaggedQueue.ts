import { useMemo } from 'react';
import { useApp } from '../../../context/AppContext';
import { buildBoothMap, upsertById } from '../../../lib/booths';
import type { ClientDataset, Event, Transaction } from '../../../types/types';
import type { AdminFeedback } from '../../events/pages/admin/adminFeedback';
import { formatIdr } from '../ledgerEngine';
import { ledgerApi } from '../ledgerApi';
import { posApi } from '../posApi';

/** Organizer review of flagged sales: dismiss the flag or void the order. */
export function useFlaggedQueue({ selectedEvent, feedback }: { selectedEvent: Event | null; feedback: AdminFeedback }) {
  const { currentUser, dataset: liveDataset, updateDataset } = useApp();
  const setErrorMsg = feedback.error;
  const showToast = feedback.toast;
  const updateLiveDataset = (updater: (prev: ClientDataset) => ClientDataset) => {
    updateDataset(updater);
  };

  const userMap = useMemo(
    () => new Map(liveDataset.users.map((u) => [u.id, u])),
    [liveDataset.users]
  );

  // tenant_events.id -> booth joined with its brand (for ledger / fraud rows)
  const boothMap = useMemo(() => buildBoothMap(liveDataset), [liveDataset]);

  const flaggedTransactions = useMemo(() => {
    if (!selectedEvent) return [];
    return liveDataset.transactions
      .filter((tx) => tx.event_id === selectedEvent.id && tx.is_flagged)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  }, [liveDataset.transactions, selectedEvent]);

  const flaggedAllEventsCount = useMemo(
    () => liveDataset.transactions.filter((tx) => tx.is_flagged).length,
    [liveDataset.transactions]
  );

  const handleDismissFraudFlag = async (txId: string) => {
    try {
      const { transaction: updatedTx } = await ledgerApi.dismissTransactionFlag(txId);
      updateLiveDataset((prev) => ({
        ...prev,
        transactions: prev.transactions.map((tx) =>
          tx.id === updatedTx.id ? updatedTx : tx
        ),
      }));
      showToast('Flag dismissed after organizer review.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to dismiss flag.');
    }
  };

  const handleAdminVoidTransaction = async (tx: Transaction) => {
    const ev = liveDataset.events.find((e) => e.id === tx.event_id);
    if (!ev) return;

    try {
      const reverseRes = await posApi.reversePosTransaction(
        {
          transaction_id: tx.id,
          admin_void_pin: ev.admin_void_pin,
        },
        currentUser?.id
      );

      updateLiveDataset((prev) => ({
        ...prev,
        transactions: prev.transactions.map((item) =>
          item.id === reverseRes.transaction.id ? reverseRes.transaction : item
        ),
        event_participants: reverseRes.participant
          ? prev.event_participants.map((p) =>
              p.id === reverseRes.participant!.id ? reverseRes.participant! : p
            )
          : prev.event_participants,
        tenant_events: upsertById(prev.tenant_events, reverseRes.tenant_event),
        stamps: reverseRes.reversed_stamp_id
          ? prev.stamps.filter((s) => s.id !== reverseRes.reversed_stamp_id)
          : prev.stamps,
      }));

      showToast(`Voided flagged transaction (${formatIdr(tx.actual_amount_idr)}).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to void transaction.');
    }
  };

  return {
    userMap, boothMap, flaggedTransactions, flaggedAllEventsCount,
    handleDismissFraudFlag, handleAdminVoidTransaction,
  };
}

export type FlaggedQueue = ReturnType<typeof useFlaggedQueue>;
