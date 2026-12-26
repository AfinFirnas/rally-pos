import { useCallback, useEffect, useState } from 'react';
import { reuseUnchanged } from '../../lib/structuralShare';
import type { BoothSupportersResponse, SupporterScope, UpdateSupporterPerkRequest } from './supporterContracts';
import { supportersApi } from './supportersApi';

export const supporterErrorText = (err: unknown, fallback: string): string =>
  err instanceof Error ? err.message : fallback;

/** A booth's supporter board and its perks, reloaded when `refreshToken` changes. */
export function useSupporterBoard(boothId: string, scope: SupporterScope, refreshToken: number) {
  const [board, setBoard] = useState<BoothSupportersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingUserId, setSavingUserId] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  const reload = useCallback(() => setReloads((n) => n + 1), []);

  useEffect(() => {
    let active = true;
    supportersApi
      .getBoothSupporters(boothId, scope)
      .then((res) => {
        if (!active) return;
        setBoard((prev) => reuseUnchanged(prev, res));
        setError(null);
      })
      .catch((err: unknown) => {
        if (active) setError(supporterErrorText(err, 'Unable to load supporters.'));
      });
    return () => {
      active = false;
    };
  }, [boothId, scope, refreshToken, reloads]);

  const changePerk = async (userId: string, change: UpdateSupporterPerkRequest): Promise<boolean> => {
    setSavingUserId(userId);
    setError(null);
    try {
      const saved = await supportersApi.updateSupporterPerk(boothId, userId, scope, change);
      setBoard((prev) =>
        prev && prev.scope === saved.scope
          ? {
              ...prev,
              supporters: prev.supporters.map((s) =>
                s.user_id === userId
                  ? { ...s, perk_claimed: saved.perk_claimed, perk_note: saved.perk_note }
                  : s
              ),
            }
          : prev
      );
      return true;
    } catch (err) {
      setError(supporterErrorText(err, 'Unable to save this perk.'));
      return false;
    } finally {
      setSavingUserId(null);
    }
  };

  // Never show one scope's rows under the other scope's label.
  const current = board && board.scope === scope && board.booth_id === boothId ? board : null;
  return { board, setBoard, supporters: current?.supporters ?? null, error, setError, savingUserId, changePerk, reload };
}
