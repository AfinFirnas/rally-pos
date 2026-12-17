import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../../../../context/AppContext';
import { defaultTicketRole, externalTicketingProviderName } from '../../../../lib/externalTicketingUi';
import { soundFeedback } from '../../../../lib/soundFeedback';
import type { ClientDataset, Event, TicketRoleType } from '../../../../types/types';
import { organizerApi } from '../../organizerApi';
import type { AdminFeedback } from './adminFeedback';

/** Event Ticket Codes tab state: generator, CSV import and the searchable registry. */
export function useTicketCodes({ selectedEvent, feedback }: { selectedEvent: Event | null; feedback: AdminFeedback }) {
  const { dataset: liveDataset, updateDataset } = useApp();
  const setErrorMsg = feedback.error;
  const showToast = feedback.toast;
  const updateLiveDataset = (updater: (prev: ClientDataset) => ClientDataset) => {
    updateDataset(updater);
  };

  // Ticket UID Generator & CSV State
  const [ticketRole, setTicketRole] = useState<TicketRoleType>('buyer');
  const [ticketBatchCount, setTicketBatchCount] = useState(5);
  const [ticketSearch, setTicketSearch] = useState('');
  const [csvBulkText, setCsvBulkText] = useState('');
  const [copiedTicketId, setCopiedTicketId] = useState<string | null>(null);

  const userMap = useMemo(
    () => new Map(liveDataset.users.map((u) => [u.id, u])),
    [liveDataset.users]
  );

  const eventTickets = useMemo(() => {
    if (!selectedEvent) return [];
    const q = ticketSearch.trim().toLowerCase();
    return liveDataset.ticket_uids
      .filter((t) => t.event_id === selectedEvent.id)
      .filter((t) => {
        if (!q) return true;
        const claimer = t.claimed_by_user_id
          ? userMap.get(t.claimed_by_user_id)?.username.toLowerCase() ?? ''
          : '';
        return t.uid_code.toLowerCase().includes(q) || claimer.includes(q);
      })
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  }, [liveDataset.ticket_uids, selectedEvent, ticketSearch, userMap]);

  // External ticketing (KYUUCON / custom / mock): visitors are verified live,
  // so the Ticket Codes generator defaults to Booth codes for that event.
  const selectedExternalProvider = externalTicketingProviderName(selectedEvent);
  useEffect(() => {
    setTicketRole(defaultTicketRole(selectedExternalProvider));
  }, [selectedEvent?.id, selectedExternalProvider]);

  const handleGenerateTickets = async () => {
    if (!selectedEvent) return;
    const count = Math.max(1, Math.min(50, ticketBatchCount));

    try {
      const { tickets: newRows } = await organizerApi.createEventTickets(
        selectedEvent.id,
        { mode: 'generate', role_type: ticketRole, count }
      );

      updateLiveDataset((prev) => ({
        ...prev,
        ticket_uids: [...newRows, ...prev.ticket_uids],
      }));
      await soundFeedback.playTapTick();
      showToast(
        `Generated ${newRows.length} ${ticketRole.toUpperCase()} Event Ticket Code(s) for ${selectedEvent.name}.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to generate tickets.');
    }
  };

  const processCsvTicketLines = async (rawText: string) => {
    if (!selectedEvent) return;
    const existingSet = new Set(liveDataset.ticket_uids.map((t) => t.uid_code.toUpperCase()));

    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const parsedTickets: Array<{ uid_code: string; role_type: TicketRoleType }> = [];
    for (const line of lines) {
      const [rawCode, rawRole] = line.split(/[,\t;]/).map((s) => s.trim());
      if (!rawCode || rawCode.toLowerCase() === 'uid_code') continue;
      const cleanCode = rawCode.toUpperCase();
      if (existingSet.has(cleanCode)) continue;
      existingSet.add(cleanCode);

      const role: TicketRoleType =
        rawRole?.toLowerCase() === 'merchant' || cleanCode.endsWith('SLR')
          ? 'merchant'
          : 'buyer';

      parsedTickets.push({
        uid_code: cleanCode,
        role_type: role,
      });
    }

    if (parsedTickets.length === 0) {
      setErrorMsg('No new unique Event Ticket Codes found in CSV input.');
      return;
    }

    try {
      const { tickets: createdTickets } = await organizerApi.createEventTickets(
        selectedEvent.id,
        { mode: 'import', tickets: parsedTickets }
      );

      updateLiveDataset((prev) => ({
        ...prev,
        ticket_uids: [...createdTickets, ...prev.ticket_uids],
      }));
      setCsvBulkText('');
      await soundFeedback.playTapTick();
      showToast(
        `Imported ${createdTickets.length} Event Ticket Code(s) into ${selectedEvent.name}.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to import CSV ticket codes.');
    }
  };

  const handleCsvFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    await processCsvTicketLines(text);
    e.target.value = '';
  };

  return {
    ticketRole, setTicketRole, ticketBatchCount, setTicketBatchCount, ticketSearch, setTicketSearch,
    csvBulkText, setCsvBulkText, copiedTicketId, setCopiedTicketId,
    userMap, eventTickets, selectedExternalProvider,
    handleGenerateTickets, processCsvTicketLines, handleCsvFileUpload,
  };
}

export type TicketCodeTools = ReturnType<typeof useTicketCodes>;
