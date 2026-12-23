import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Circle,
  Download,
  Eye,
  HeartHandshake,
  Loader2,
  Lock,
  Pencil,
} from 'lucide-react';
import { UserAvatar } from '../../../components/UserAvatar';
import { getPodiumStyles } from '../../../components/event/leaderboardUtils';
import { downloadCsv } from '../../../lib/csv';
import type { ClientDataset, EventBooth, SupporterBoardVisibility } from '../../../types/types';
import { formatIdr } from '../ledgerEngine';
import {
  PERK_NOTE_MAX_LENGTH,
  type BoothSupporter,
  type BoothSupportersResponse,
  type SupporterScope,
  type UpdateSupporterPerkRequest,
} from '../supporterContracts';
import { supportersCsv, supportersCsvFilename } from '../supporterCsv';
import { supportersApi } from '../supportersApi';

const SCOPES: ReadonlyArray<{ value: SupporterScope; label: string }> = [
  { value: 'event', label: 'This Event' },
  { value: 'all_time', label: 'All-Time' },
];

const VISIBILITIES: ReadonlyArray<{ value: SupporterBoardVisibility; label: string }> = [
  { value: 'private', label: 'Private (Only Me)' },
  { value: 'top3', label: 'Show Top 3' },
  { value: 'top10', label: 'Show Top 10' },
];

const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

interface BoothSupportersPanelProps {
  booth: EventBooth;
  onDatasetChange: (updater: (prev: ClientDataset) => ClientDataset) => void;
  /** Bumped by live updates (new sale, void, claim) to reload the board. */
  refreshToken?: number;
}

/** Seller Console: who spent the most at this booth, and who already got a thank-you. */
export const BoothSupportersPanel: React.FC<BoothSupportersPanelProps> = ({
  booth,
  onDatasetChange,
  refreshToken = 0,
}) => {
  const [scope, setScope] = useState<SupporterScope>('event');
  const [board, setBoard] = useState<BoothSupportersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingVisibility, setSavingVisibility] = useState(false);
  const [savingUserId, setSavingUserId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    supportersApi
      .getBoothSupporters(booth.id, scope)
      .then((res) => {
        if (!active) return;
        setBoard(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (active) setError(errorText(err, 'Unable to load supporters.'));
      });
    return () => {
      active = false;
    };
  }, [booth.id, scope, refreshToken]);

  const changeVisibility = async (visibility: SupporterBoardVisibility) => {
    setSavingVisibility(true);
    setError(null);
    try {
      const saved = (await supportersApi.updateSupporterVisibility(booth.id, visibility))
        .supporter_board_visibility;
      setBoard((prev) => (prev ? { ...prev, visibility: saved } : prev));
      onDatasetChange((prev) => ({
        ...prev,
        tenants: prev.tenants.map((t) =>
          t.id === booth.tenant_id ? { ...t, supporter_board_visibility: saved } : t
        ),
      }));
    } catch (err) {
      setError(errorText(err, 'Unable to update visibility.'));
    } finally {
      setSavingVisibility(false);
    }
  };

  const changePerk = async (userId: string, change: UpdateSupporterPerkRequest) => {
    setSavingUserId(userId);
    setError(null);
    try {
      const saved = await supportersApi.updateSupporterPerk(booth.id, userId, scope, change);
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
      setError(errorText(err, 'Unable to save this perk.'));
      return false;
    } finally {
      setSavingUserId(null);
    }
  };

  // Never show one scope's rows under the other scope's label.
  const current = board && board.scope === scope && board.booth_id === booth.id ? board : null;

  return (
    <SupportersBoard
      brandName={booth.brand_name}
      scope={scope}
      visibility={board?.visibility ?? null}
      supporters={current?.supporters ?? null}
      error={error}
      savingVisibility={savingVisibility}
      savingUserId={savingUserId}
      onScopeChange={setScope}
      onVisibilityChange={(v) => void changeVisibility(v)}
      onPerkChange={changePerk}
      onExport={() => {
        if (!current) return;
        downloadCsv(
          supportersCsvFilename(booth.booth_number, scope, new Date()),
          supportersCsv(current.supporters)
        );
      }}
    />
  );
};

export interface SupportersBoardProps {
  brandName: string;
  scope: SupporterScope;
  /** null until the board has loaded. */
  visibility: SupporterBoardVisibility | null;
  /** null while loading. */
  supporters: readonly BoothSupporter[] | null;
  error: string | null;
  savingVisibility: boolean;
  savingUserId: string | null;
  onScopeChange: (scope: SupporterScope) => void;
  onVisibilityChange: (visibility: SupporterBoardVisibility) => void;
  onPerkChange: (userId: string, change: UpdateSupporterPerkRequest) => Promise<boolean>;
  onExport: () => void;
}

export const SupportersBoard: React.FC<SupportersBoardProps> = ({
  brandName,
  scope,
  visibility,
  supporters,
  error,
  savingVisibility,
  savingUserId,
  onScopeChange,
  onVisibilityChange,
  onPerkChange,
  onExport,
}) => (
  <div className="space-y-4">
    <div className="rounded-2xl border border-line bg-surface p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-lg font-semibold text-ink">
            <HeartHandshake className="h-5 w-5 shrink-0 text-gold-ink" aria-hidden="true" />
            Top Supporters
          </h2>
          <p className="mt-0.5 text-xs text-ink-muted">
            Ranked by Rupiah spent at {brandName}
            {scope === 'all_time' ? ', across all your events' : ''}. Voided sales don&rsquo;t count.
          </p>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <div className="tm-seg flex-1 sm:flex-none" role="group" aria-label="Supporter period">
            {SCOPES.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={scope === option.value}
                onClick={() => onScopeChange(option.value)}
                className={`tm-seg-btn min-h-[40px] flex-1 whitespace-nowrap sm:flex-none sm:px-4 ${
                  scope === option.value ? 'tm-seg-btn-active' : ''
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={onExport}
            disabled={!supporters || supporters.length === 0}
            className="tm-btn-ghost tm-disabled min-h-[44px] whitespace-nowrap px-3.5 text-xs"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            Export CSV
          </button>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-4">
        <div className="min-w-0 flex-1 basis-56">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-ink">
            {visibility === null || visibility === 'private' ? (
              <Lock className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
            ) : (
              <Eye className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
            )}
            Public visibility
          </p>
          <p className="mt-0.5 text-[11px] text-ink-muted">
            {visibility === null || visibility === 'private'
              ? 'Visitors can’t see this board.'
              : `Checked-in visitors see this event’s ${
                  visibility === 'top3' ? 'Top 3' : 'Top 10'
                } on your booth card. Your menu stays hidden.`}
          </p>
        </div>
        <div className="tm-seg w-full sm:w-auto" role="group" aria-label="Public visibility">
          {VISIBILITIES.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={visibility === option.value}
              disabled={savingVisibility || visibility === null}
              onClick={() => {
                if (visibility !== option.value) onVisibilityChange(option.value);
              }}
              className={`tm-seg-btn min-h-[40px] flex-auto whitespace-nowrap px-1.5 sm:flex-none sm:px-3 ${
                visibility === option.value ? 'tm-seg-btn-active' : ''
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
    </div>

    {error && (
      <div role="alert" className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
        {error}
      </div>
    )}

    {supporters === null ? (
      !error && (
        <p role="status" className="flex items-center justify-center gap-2 rounded-2xl border border-line bg-surface py-12 text-sm text-ink-muted">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Loading supporters...
        </p>
      )
    ) : supporters.length === 0 ? (
      <div className="rounded-2xl border border-line bg-surface px-4 py-12 text-center">
        <p className="text-sm font-semibold text-ink">No supporters yet</p>
        <p className="mx-auto mt-1 max-w-sm text-xs text-ink-muted">
          Visitors appear here once you scan their pass at checkout or they claim a walk-up receipt.
        </p>
      </div>
    ) : (
      <ol className="space-y-2">
        {supporters.map((supporter) => (
          <SupporterRow
            // The note editor belongs to one board: reset it when the scope changes.
            key={`${scope}-${supporter.user_id}`}
            supporter={supporter}
            saving={savingUserId === supporter.user_id}
            onPerkChange={(change) => onPerkChange(supporter.user_id, change)}
          />
        ))}
      </ol>
    )}
  </div>
);

const ROW_TINTS: Record<number, string> = {
  1: 'border-gold/60 tint-gold',
  2: 'border-line-strong tint-silver',
  3: 'border-flame-700/60 tint-bronze',
};

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

const SupporterRow: React.FC<{
  supporter: BoothSupporter;
  saving: boolean;
  onPerkChange: (change: UpdateSupporterPerkRequest) => Promise<boolean>;
}> = ({ supporter, saving, onPerkChange }) => {
  const [noteDraft, setNoteDraft] = useState<string | null>(null);
  const podium = supporter.rank <= 3 ? getPodiumStyles(supporter.rank) : null;

  const saveNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (await onPerkChange({ perk_note: (noteDraft ?? '').trim() })) setNoteDraft(null);
  };

  return (
    <li
      className={`rounded-2xl border bg-surface p-3 sm:px-4 ${
        ROW_TINTS[supporter.rank] ?? 'border-line'
      }`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <span
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold tabular-nums ${
            podium ? podium.medal : 'border border-line bg-raised text-ink-muted'
          }`}
        >
          #{supporter.rank}
        </span>
        <UserAvatar
          name={supporter.display_name}
          src={supporter.avatar_url}
          className="h-9 w-9 rounded-full border border-line-strong"
          initialClassName="text-sm"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-ink">{supporter.display_name}</p>
          <p className="text-[11px] text-ink-muted tabular-nums">
            {plural(supporter.transaction_count, 'order')} &middot; {plural(supporter.items_count, 'item')}
            <span className="hidden sm:inline">
              {' '}
              &middot; Last visit{' '}
              {new Date(supporter.last_visit_at).toLocaleDateString('id-ID', {
                day: 'numeric',
                month: 'short',
                year: 'numeric',
              })}
            </span>
          </p>
        </div>
        <span
          className={`shrink-0 whitespace-nowrap text-sm font-semibold tabular-nums sm:text-base ${
            podium ? podium.amount : 'text-ink'
          }`}
        >
          {formatIdr(supporter.total_spend_idr)}
        </span>

        <div className="flex w-full items-center justify-between gap-2 lg:w-80">
          <button
            type="button"
            onClick={() => setNoteDraft((prev) => (prev === null ? supporter.perk_note ?? '' : null))}
            aria-expanded={noteDraft !== null}
            className="inline-flex min-h-[40px] min-w-0 items-center gap-1.5 rounded-lg px-1.5 text-xs text-ink-muted hover:text-ink"
            title={supporter.perk_note ?? undefined}
          >
            <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{supporter.perk_note ?? 'Add note'}</span>
          </button>
          <button
            type="button"
            role="checkbox"
            aria-checked={supporter.perk_claimed}
            aria-label={`Perk claimed by ${supporter.display_name}`}
            disabled={saving}
            onClick={() => void onPerkChange({ perk_claimed: !supporter.perk_claimed })}
            className={`inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-semibold transition disabled:opacity-60 ${
              supporter.perk_claimed
                ? 'border-transparent bg-accent-soft text-accent-strong'
                : 'border-line-strong text-ink-muted hover:text-ink'
            }`}
          >
            {supporter.perk_claimed ? (
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Circle className="h-4 w-4" aria-hidden="true" />
            )}
            Perk Claimed
          </button>
        </div>
      </div>

      {noteDraft !== null && (
        <form onSubmit={(e) => void saveNote(e)} className="mt-2.5 flex gap-2">
          <input
            type="text"
            autoFocus
            value={noteDraft}
            maxLength={PERK_NOTE_MAX_LENGTH}
            onChange={(e) => setNoteDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setNoteDraft(null);
            }}
            placeholder="e.g. Signed cheki, shoutout"
            aria-label={`Perk note for ${supporter.display_name}`}
            className="tm-input min-h-[40px] min-w-0 flex-1 px-3 text-xs"
          />
          <button type="submit" disabled={saving} className="tm-btn-primary tm-disabled min-h-[40px] px-4 text-xs">
            Save
          </button>
        </form>
      )}
    </li>
  );
};
