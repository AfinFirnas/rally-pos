import { useMemo, useState } from 'react';
import { useApp } from '../../../../context/AppContext';
import { buildEventBooths, isOrganizerOwnedBooth, upsertById } from '../../../../lib/booths';
import { soundFeedback } from '../../../../lib/soundFeedback';
import type { ClientDataset, Event } from '../../../../types/types';
import { organizerApi } from '../../organizerApi';
import type { AdminFeedback } from './adminFeedback';

/** Floor Traffic Radar, Cold-Booth Bounty and Hourly Hidden Bounty state. */
export function useBounties({ selectedEvent, feedback }: { selectedEvent: Event | null; feedback: AdminFeedback }) {
  const { currentUser, dataset: liveDataset, updateDataset } = useApp();
  const setErrorMsg = feedback.error;
  const showToast = feedback.toast;
  const updateLiveDataset = (updater: (prev: ClientDataset) => ClientDataset) => {
    updateDataset(updater);
  };

  // Cold-Booth Bounty Selection (max 3 booths)
  const [selectedColdBoothIds, setSelectedColdBoothIds] = useState<string[]>([]);
  const [coldMultiplierInput, setColdMultiplierInput] = useState('1.25');

  const userMap = useMemo(
    () => new Map(liveDataset.users.map((u) => [u.id, u])),
    [liveDataset.users]
  );

  // Floor Traffic Radar: prioritize booths with the fewest unique buyers.
  // Organizer-owned booths (e.g. Event HQ) are never boost / bounty targets.
  const { radarBooths, organizerBooths } = useMemo(() => {
    if (!selectedEvent) return { radarBooths: [], organizerBooths: [] };
    const all = buildEventBooths(liveDataset, selectedEvent.id);
    const isOrgBooth = (b: (typeof all)[number]) =>
      isOrganizerOwnedBooth(b, liveDataset.tenants, userMap);
    return {
      radarBooths: all
        .filter((b) => !isOrgBooth(b))
        .sort((a, b) => {
          const buyerDifference = a.total_buyers - b.total_buyers;
          if (buyerDifference !== 0) {
            return buyerDifference;
          }
          return a.event_sales_idr - b.event_sales_idr;
        }),
      organizerBooths: all.filter(isOrgBooth),
    };
  }, [liveDataset, selectedEvent, userMap]);

  const toggleColdBoothSelection = (tenantId: string) => {
    setSelectedColdBoothIds((prev) => {
      if (prev.includes(tenantId)) {
        return prev.filter((id) => id !== tenantId);
      }
      if (prev.length >= 3) {
        setErrorMsg('You can select up to 3 quiet booths at a time for Cold-Booth Bounty.');
        return prev;
      }
      setErrorMsg(null);
      return [...prev, tenantId];
    });
  };

  const handleActivateColdBounty = async () => {
    if (!selectedEvent || selectedColdBoothIds.length === 0) return;
    const parsedMult = Number.parseFloat(coldMultiplierInput);
    const multiplier =
      Number.isFinite(parsedMult) && parsedMult >= 1.05 && parsedMult <= 3.0
        ? Math.round(parsedMult * 100) / 100
        : 1.25;

    try {
      const { tenant_events: updatedBooths, announcement } =
        await organizerApi.activateColdBounty(
          selectedEvent.id,
          {
            tenant_event_ids: selectedColdBoothIds,
            multiplier,
            duration_minutes: 30,
          },
          currentUser ?? undefined
        );

      const updatedMap = new Map(updatedBooths.map((te) => [te.id, te]));
      updateLiveDataset((prev) => ({
        ...prev,
        tenant_events: prev.tenant_events.map((te) => updatedMap.get(te.id) ?? te),
        event_chat_messages: announcement
          ? [announcement, ...prev.event_chat_messages]
          : prev.event_chat_messages,
      }));

      setSelectedColdBoothIds([]);
      await soundFeedback.playBountyFanfare(false);
      showToast(
        `Activated 30-min ${multiplier}x Gold Cold-Booth Bounty on ${updatedBooths.length} booth(s)!`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to activate Cold-Booth Bounty.');
    }
  };

  const handleClearColdBounty = async (tenantEventId: string) => {
    if (!selectedEvent) return;
    try {
      const { tenant_event: updatedBooth } = await organizerApi.clearColdBounty(
        selectedEvent.id,
        tenantEventId
      );
      updateLiveDataset((prev) => ({
        ...prev,
        tenant_events: upsertById(prev.tenant_events, updatedBooth),
      }));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to stop boost.');
    }
  };

  // --------------------------------------------------------------------------
  // 4. HOURLY HIDDEN BOUNTY SCHEDULER, FRAUD QUEUE & MASTER LEDGER CSV
  // --------------------------------------------------------------------------

  const handleToggleHiddenBounty = async (tenantEventId: string, nextValue: boolean) => {
    try {
      const { tenant_event: updatedBooth } = await organizerApi.toggleHiddenBounty(
        tenantEventId,
        nextValue
      );
      updateLiveDataset((prev) => ({
        ...prev,
        tenant_events: upsertById(prev.tenant_events, updatedBooth),
      }));
      await soundFeedback.playTapTick();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to toggle hidden bounty.');
    }
  };

  const handleRotateHourlyHiddenBounties = async () => {
    if (!selectedEvent || radarBooths.length === 0) return;
    const targetCount = Math.min(
      radarBooths.length,
      Math.max(3, Math.min(5, Math.ceil(radarBooths.length / 2)))
    );

    try {
      const { tenant_events: rotatedBooths } = await organizerApi.rotateHiddenBounties(
        selectedEvent.id,
        targetCount
      );
      const updatedMap = new Map(rotatedBooths.map((te) => [te.id, te]));
      updateLiveDataset((prev) => ({
        ...prev,
        tenant_events: prev.tenant_events.map((te) => updatedMap.get(te.id) ?? te),
      }));

      const activeCount = rotatedBooths.filter((b) => b.is_hidden_bounty).length;
      await soundFeedback.playBountyFanfare(false);
      showToast(
        `Rotated ${activeCount} secret Hourly Hidden Bounty booths for ${selectedEvent.name}!`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to rotate hidden bounties.');
    }
  };

  return {
    radarBooths, organizerBooths, selectedColdBoothIds, coldMultiplierInput, setColdMultiplierInput,
    toggleColdBoothSelection, handleActivateColdBounty, handleClearColdBounty,
    handleToggleHiddenBounty, handleRotateHourlyHiddenBounties,
  };
}

export type BountyTools = ReturnType<typeof useBounties>;
