import React, { useCallback, useEffect, useState } from 'react';
import { HardDrive, Loader2 } from 'lucide-react';
import { digitalApi } from '../digitalApi';
import { BYTES_PER_MB, MAX_QUOTA_MB, type BrandStorage, type StorageOverview } from '../digitalContracts';
import { formatBytes, photoCountLabel } from '../photoRules';
import { StorageMeter } from '../components/StorageMeter';
import type { AdminFeedback } from '../../events/pages/admin/adminFeedback';

/** Whole megabytes, or why the typed value is not a quota. */
export function parseQuotaMb(raw: string): number | string {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return 'Enter the quota as whole megabytes, for example 2000.';
  const mb = Number(text);
  return mb > MAX_QUOTA_MB ? `A quota can be at most ${MAX_QUOTA_MB.toLocaleString('en-US')} MB.` : mb;
}

/** Organizer Console → Storage: total photo storage and the quota of each booth. */
export const OrganizerStoragePanel: React.FC<{ feedback: AdminFeedback }> = ({ feedback }) => {
  const [overview, setOverview] = useState<StorageOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setOverview(await digitalApi.getStorageOverview());
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load the storage overview.');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const saveQuota = async (brand: BrandStorage, quotaMb: number | null) => {
    try {
      const saved = await digitalApi.setStorageQuota(brand.tenant_id, quotaMb);
      setOverview(
        (prev) =>
          prev && {
            ...prev,
            brands: prev.brands.map((b) =>
              b.tenant_id === saved.tenant_id
                ? { ...b, storage_quota_mb: saved.storage_quota_mb, quota_bytes: saved.quota_bytes }
                : b
            ),
          }
      );
      feedback.toast(`${brand.brand_name} can now store ${formatBytes(saved.quota_bytes)} of photos.`);
    } catch (err) {
      feedback.error(err instanceof Error ? err.message : 'The quota could not be saved.');
    }
  };

  if (loadError) {
    return (
      <div role="alert" className="rounded-2xl border border-line bg-surface p-6 text-center">
        <p className="text-sm text-ink">{loadError}</p>
        <button type="button" onClick={() => void load()} className="tm-btn-secondary mt-3 min-h-[44px] px-4 text-sm">
          Try again
        </button>
      </div>
    );
  }
  if (!overview) {
    return (
      <p role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-ink-muted">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Loading storage...
      </p>
    );
  }
  return <StorageOverviewView overview={overview} onSaveQuota={saveQuota} />;
};

interface StorageOverviewViewProps {
  overview: StorageOverview;
  onSaveQuota: (brand: BrandStorage, quotaMb: number | null) => Promise<void>;
}

export const StorageOverviewView: React.FC<StorageOverviewViewProps> = ({ overview, onSaveQuota }) => (
  <section className="rounded-2xl border border-line bg-surface p-4 sm:p-6">
    <div className="flex items-start gap-2.5">
      <HardDrive className="mt-1 h-5 w-5 shrink-0 text-ink-muted" aria-hidden="true" />
      <div>
        <h2 className="text-lg font-semibold text-ink">Photo Pack Storage</h2>
        <p className="text-xs text-ink-muted">
          All booths share one storage. New uploads stop at the limit, so RallyPOS stays inside the free tier.
        </p>
      </div>
    </div>
    <div className="mt-4 rounded-xl border border-line bg-recess px-3.5 py-3">
      <StorageMeter label="All booths together" usedBytes={overview.used_bytes} limitBytes={overview.max_bytes} />
      {Boolean(overview.event_banner_count) && (
        <p className="mt-2 text-[11px] text-ink-muted" data-testid="storage-event-banners">
          Includes {overview.event_banner_count} {overview.event_banner_count === 1 ? 'event banner' : 'event banners'} (
          {formatBytes(overview.event_banner_bytes ?? 0)}), not part of any booth&rsquo;s quota.
        </p>
      )}
    </div>

    <h3 className="mt-6 text-sm font-semibold text-ink">Quota per booth</h3>
    <p className="text-xs text-ink-muted">
      {formatBytes(overview.default_quota_mb * BYTES_PER_MB)} unless you set another. It covers all events of a brand.
    </p>
    {overview.brands.length === 0 ? (
      <p className="mt-3 rounded-xl border border-dashed border-line py-8 text-center text-xs text-ink-muted">
        No booths have registered yet.
      </p>
    ) : (
      <ul className="mt-3 divide-y divide-line rounded-xl border border-line bg-recess">
        {overview.brands.map((brand) => (
          <BrandQuotaRow
            key={brand.tenant_id}
            brand={brand}
            defaultQuotaMb={overview.default_quota_mb}
            onSave={(quotaMb) => onSaveQuota(brand, quotaMb)}
          />
        ))}
      </ul>
    )}
  </section>
);

const BrandQuotaRow: React.FC<{
  brand: BrandStorage;
  defaultQuotaMb: number;
  onSave: (quotaMb: number | null) => Promise<void>;
}> = ({ brand, defaultQuotaMb, onSave }) => {
  const currentMb = brand.storage_quota_mb ?? defaultQuotaMb;
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const value = draft ?? String(currentMb);
  const isOverride = brand.storage_quota_mb !== null;

  const save = async (quotaMb: number | null) => {
    setSaving(true);
    setError(null);
    await onSave(quotaMb);
    setDraft(null);
    setSaving(false);
  };

  return (
    <li className="grid gap-3 px-3.5 py-3.5 md:grid-cols-[minmax(0,1fr)_auto] md:items-center md:gap-6">
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold text-ink">
          {brand.brand_name}
          {brand.active_booth_numbers.length > 0 && (
            <span className="font-medium text-ink-muted"> &middot; Booth {brand.active_booth_numbers.join(', ')}</span>
          )}
        </p>
        <p className="mb-2 truncate text-[11px] text-ink-muted">
          {brand.owner_username} &middot; {brand.album_count} {brand.album_count === 1 ? 'pack' : 'packs'} &middot;{' '}
          {photoCountLabel(brand.photo_count)}
        </p>
        <StorageMeter label="Used" usedBytes={brand.used_bytes} limitBytes={brand.quota_bytes} />
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const quota = parseQuotaMb(value);
          if (typeof quota === 'string') setError(quota);
          else void save(quota);
        }}
      >
        <label className="flex items-center gap-2 text-xs font-semibold text-ink-muted">
          <span className="sr-only">Quota for {brand.brand_name} in MB</span>
          <input
            type="text"
            inputMode="numeric"
            value={value}
            onChange={(e) => {
              setDraft(e.target.value);
              setError(null);
            }}
            className="tm-input min-h-[44px] w-24 px-3 text-right text-sm font-medium tabular-nums"
          />
          MB
        </label>
        <button type="submit" disabled={saving || value.trim() === String(currentMb)} className="tm-btn-primary min-h-[44px] px-4 text-xs">
          Save
        </button>
        {/* Keeps its place, so the fields line up from row to row. */}
        <button
          type="button"
          disabled={saving}
          onClick={() => void save(null)}
          className={`tm-btn-ghost min-h-[44px] px-3 text-xs ${isOverride ? '' : 'hidden sm:invisible sm:inline-flex'}`}
        >
          Use default
        </button>
        {error && (
          <p role="alert" className="w-full text-[11px] text-danger">
            {error}
          </p>
        )}
      </form>
    </li>
  );
};
