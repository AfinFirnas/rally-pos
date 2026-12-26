import React, { useEffect, useState } from 'react';
import { HeartHandshake } from 'lucide-react';
import type { ClientDataset } from '../../../types/types';
import { fanmeetApi } from '../fanmeetApi';
import { withFanmeetSettings, type FanmeetSettings, type FanmeetSettingsChange } from '../fanmeetContracts';
import { BoardVisibilityField } from './BoardVisibilityField';
import { FanmeetSettingsPanel } from './FanmeetSettingsPanel';

interface BrandFanmeetSettingsProps {
  tenantId: string;
  onDatasetChange: (updater: (prev: ClientDataset) => ClientDataset) => void;
}

/** Booth Setup without an event: the fanmeet settings every booth of the brand uses. */
export const BrandFanmeetSettings: React.FC<BrandFanmeetSettingsProps> = ({ tenantId, onDatasetChange }) => {
  const [settings, setSettings] = useState<FanmeetSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fanmeetApi.getBrandFanmeetSettings(tenantId).then(
      (loaded) => {
        if (active) setSettings(loaded);
      },
      (err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load your fanmeet settings.');
      }
    );
    return () => {
      active = false;
    };
  }, [tenantId]);

  const save = async (change: FanmeetSettingsChange) => {
    setSaving(true);
    setError(null);
    try {
      const saved = await fanmeetApi.updateBrandFanmeetSettings(tenantId, change);
      setSettings(saved);
      onDatasetChange((prev) => ({
        ...prev,
        tenants: prev.tenants.map((t) => (t.id === tenantId ? withFanmeetSettings(t, saved) : t)),
      }));
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save these settings.');
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4 lg:col-span-12">
      <section className="rounded-2xl border border-line bg-surface p-4 sm:p-6">
        <div className="flex items-start gap-2.5">
          <HeartHandshake className="mt-1 h-5 w-5 shrink-0 text-ink-muted" aria-hidden="true" />
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-ink">Fanmeet Defaults</h2>
            <p className="text-xs text-ink-muted">
              Used by the supporter board and fanmeet page of your booth at every event.
            </p>
          </div>
        </div>
        <div className="mt-4 border-t border-line pt-4">
          <BoardVisibilityField
            visibility={settings?.supporter_board_visibility ?? null}
            saving={saving}
            onChange={save}
          />
        </div>
        {error && (
          <p role="alert" className="mt-4 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
            {error}
          </p>
        )}
      </section>
      {settings && <FanmeetSettingsPanel settings={settings} saving={saving} onSave={save} />}
    </div>
  );
};
