import React, { useState } from 'react';
import { Download, HeartHandshake, QrCode } from 'lucide-react';
import { downloadCsv } from '../../../lib/csv';
import type { ClientDataset, EventBooth, SupporterBoardVisibility } from '../../../types/types';
import { BoardVisibilityField } from '../../fanmeet/components/BoardVisibilityField';
import { BoothShareQrModal } from '../../fanmeet/components/BoothShareQrModal';
import { FanmeetSettingsPanel } from '../../fanmeet/components/FanmeetSettingsPanel';
import { fanmeetApi } from '../../fanmeet/fanmeetApi';
import { withFanmeetSettings, type FanmeetSettings, type FanmeetSettingsChange } from '../../fanmeet/fanmeetContracts';
import type { BoothSupporter, SupporterScope, UpdateSupporterPerkRequest } from '../supporterContracts';
import { supportersCsv, supportersCsvFilename } from '../supporterCsv';
import { supporterErrorText, useSupporterBoard } from '../useSupporterBoard';
import { SupporterList } from './SupporterList';

const SCOPES: ReadonlyArray<{ value: SupporterScope; label: string }> = [
  { value: 'event', label: 'This Event' },
  { value: 'all_time', label: 'All-Time' },
];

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
  const { board, setBoard, supporters, error, setError, savingUserId, changePerk, reload } = useSupporterBoard(
    booth.id,
    scope,
    refreshToken
  );
  const [savingSettings, setSavingSettings] = useState(false);
  const [sharing, setSharing] = useState(false);

  const changeSettings = async (change: FanmeetSettingsChange) => {
    setSavingSettings(true);
    setError(null);
    try {
      const saved = await fanmeetApi.updateFanmeetSettings(booth.id, change);
      setBoard((prev) =>
        prev ? { ...prev, visibility: saved.supporter_board_visibility, settings: saved } : prev
      );
      onDatasetChange((prev) => ({
        ...prev,
        tenants: prev.tenants.map((t) => (t.id === booth.tenant_id ? withFanmeetSettings(t, saved) : t)),
      }));
      // New tiers change the badges of the rows below.
      if (change.supporter_tiers !== undefined) reload();
      return true;
    } catch (err) {
      setError(supporterErrorText(err, 'Unable to save these settings.'));
      return false;
    } finally {
      setSavingSettings(false);
    }
  };

  return (
    <>
      <SupportersBoard
        brandName={booth.brand_name}
        scope={scope}
        visibility={board?.visibility ?? null}
        settings={board?.settings ?? null}
        supporters={supporters}
        error={error}
        savingSettings={savingSettings}
        savingUserId={savingUserId}
        onScopeChange={setScope}
        onSettingsChange={changeSettings}
        onPerkChange={changePerk}
        onShare={() => setSharing(true)}
        onExport={() => {
          if (!supporters) return;
          downloadCsv(
            supportersCsvFilename(booth.booth_number, scope, new Date()),
            supportersCsv(supporters)
          );
        }}
      />
      {sharing && (
        <BoothShareQrModal
          eventId={booth.event_id}
          boothId={booth.id}
          boothNumber={booth.booth_number}
          brandName={booth.brand_name}
          isPrivate={board?.visibility === 'private'}
          onClose={() => setSharing(false)}
        />
      )}
    </>
  );
};

export interface SupportersBoardProps {
  brandName: string;
  scope: SupporterScope;
  /** null until the board has loaded. */
  visibility: SupporterBoardVisibility | null;
  /** Fanmeet goal and tiers; null until loaded (and on APIs before Phase 19). */
  settings: FanmeetSettings | null;
  /** null while loading. */
  supporters: readonly BoothSupporter[] | null;
  error: string | null;
  savingSettings: boolean;
  savingUserId: string | null;
  onScopeChange: (scope: SupporterScope) => void;
  onSettingsChange: (change: FanmeetSettingsChange) => Promise<boolean>;
  onPerkChange: (userId: string, change: UpdateSupporterPerkRequest) => Promise<boolean>;
  onShare: () => void;
  onExport: () => void;
}

export const SupportersBoard: React.FC<SupportersBoardProps> = ({
  brandName,
  scope,
  visibility,
  settings,
  supporters,
  error,
  savingSettings,
  savingUserId,
  onScopeChange,
  onSettingsChange,
  onPerkChange,
  onShare,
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
          <button
            type="button"
            onClick={onShare}
            className="tm-btn-primary min-h-[44px] flex-1 whitespace-nowrap px-3.5 text-xs sm:flex-none"
          >
            <QrCode className="h-4 w-4" aria-hidden="true" />
            Share / Table QR
          </button>
        </div>
      </div>

      <div className="mt-4 border-t border-line pt-4">
        <BoardVisibilityField visibility={visibility} saving={savingSettings} onChange={onSettingsChange} />
      </div>
    </div>

    {settings && <FanmeetSettingsPanel settings={settings} saving={savingSettings} onSave={onSettingsChange} />}

    {error && (
      <div role="alert" className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
        {error}
      </div>
    )}

    <SupporterList
      scope={scope}
      supporters={supporters}
      tiers={settings?.supporter_tiers ?? []}
      failed={error !== null}
      savingUserId={savingUserId}
      onPerkChange={onPerkChange}
    />
  </div>
);
