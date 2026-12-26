import React, { useMemo, useState } from 'react';
import {
  Check,
  ImageIcon,
  ImagePlus,
  Infinity as InfinityIcon,
  Minus,
  Pencil,
  Plus,
  Save,
  Sparkles,
  Store,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { formatIdr, parseIdrInput } from '../ledgerEngine';
import { soundFeedback } from '../../../lib/soundFeedback';
import { matchPresetMascotId, PRESET_MASCOTS, presetTemplateUrl, resolveStampImage } from '../../../lib/stampBadge';
import type { UpdateBoothProfileRequest, UpdateBrandProfileRequest } from '../salesContracts';
import { tenantApi } from '../tenantApi';
import { upsertById } from '../../../lib/booths';
import { IdrInput } from '../../../components/IdrInput';
import { QrisImageSettings } from './QrisImageSettings';
import { SquareImagePicker } from '../../../components/SquareImagePicker';
import { cropImageToSquareDataUrl } from '../../../lib/squareImage';
import {
  effectiveStock,
  MAX_STOCK_QTY,
  parseStockInput,
  pendingStockChanges,
  setStockDraft,
  stepStockDraft,
  stockBadgeClass,
  stockBadgeLabel,
  typeStockDraft,
  type StockDrafts,
} from '../itemStock';
import { itemTypeTag, ITEM_NEEDS_ALBUM_MESSAGE } from '../../digital/digitalContracts';
import { DigitalPackManager } from '../../digital/components/DigitalPackManager';
import { ItemTypeFields, PHYSICAL_ITEM, type ItemTypeDraft } from '../../digital/components/ItemTypeFields';
import { useBoothAlbums } from '../../digital/useBoothAlbums';
import { BrandFanmeetSettings } from '../../fanmeet/components/BrandFanmeetSettings';
import type { ClientDataset, Event, EventBooth, Tenant, TenantItem } from '../../../types/types';

/**
 * Phase 13: one catalog row's stock line. Every control edits a local DRAFT
 * (nothing is saved until "Save Stock Changes"). All four controls always
 * render (disabled when they do not apply) and the input has a fixed width,
 * so the line keeps the same shape from "Unlimited" to "1,000,000 in stock".
 */
const ItemStockControl: React.FC<{
  item: TenantItem;
  /** Draft if pending, else the saved value. null = Unlimited. */
  value: number | null;
  dirty: boolean;
  disabled: boolean;
  onStep: (delta: number) => void;
  onType: (raw: string) => void;
  onUnlimited: () => void;
}> = ({ item, value, dirty, disabled, onStep, onType, onUnlimited }) => {
  const stepBtn =
    'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line bg-raised text-ink-muted hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-40';

  return (
    <div className="flex items-center justify-between gap-2">
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          className={`min-w-0 truncate whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-semibold tabular-nums ${stockBadgeClass(value)}`}
        >
          {stockBadgeLabel(value)}
        </span>
        {dirty && (
          <span className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-ink-muted">
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-brand" />
            Unsaved
          </span>
        )}
      </span>
      <div className="flex shrink-0 items-center gap-1" role="group" aria-label={`${item.item_name} stock`}>
        <button
          type="button"
          className={stepBtn}
          disabled={disabled || value === null || value <= 0}
          onClick={() => onStep(-1)}
          aria-label={`One less ${item.item_name} in stock`}
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <input
          type="text"
          inputMode="numeric"
          maxLength={7}
          value={value === null ? '' : String(value)}
          disabled={disabled}
          placeholder="∞"
          onChange={(e) => onType(e.target.value)}
          onKeyDown={(e) => {
            // Enter only confirms the draft locally; saving is the footer button.
            if (e.key === 'Enter') {
              e.preventDefault();
              (e.target as HTMLInputElement).blur();
            }
          }}
          aria-label={`${item.item_name} stock count (blank = unlimited)`}
          title="Stock count. Leave blank for Unlimited."
          className="tm-input h-7 w-20 rounded-lg px-1.5 text-center text-xs tabular-nums"
        />
        <button
          type="button"
          className={stepBtn}
          disabled={disabled || (value !== null && value >= MAX_STOCK_QTY)}
          onClick={() => onStep(+1)}
          aria-label={value === null ? `Start tracking ${item.item_name} stock at 1` : `One more ${item.item_name} in stock`}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          className={stepBtn}
          disabled={disabled || value === null}
          onClick={onUnlimited}
          aria-label={`Make ${item.item_name} unlimited`}
          title="Stop tracking (Unlimited)"
        >
          <InfinityIcon className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
};

interface BoothSetupPanelProps {
  /** The reusable brand being set up. Everything but the booth number belongs to it. */
  brand: Tenant;
  /** Seller Console only: the event and this brand's booth there. Omitted on the Profile page. */
  atEvent?: { event: Event; booth: EventBooth };
  dataset: ClientDataset;
  onDatasetChange: (updater: (prev: ClientDataset) => ClientDataset) => void;
}

/**
 * Add / edit an item. Phones: a two-column grid, so that the price gets a row
 * of its own next to the photo. From sm up: one compact line.
 */
const ITEM_FORM_CLASS = 'grid grid-cols-2 items-center gap-2 sm:flex sm:flex-wrap';
const EDIT_BUTTON_CLASS =
  'order-last inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg p-1.5 text-xs font-semibold sm:order-none sm:min-h-0';

// Phase 14: preset mascots are artwork templates only. The stored stamp has
// no label; every badge renders the booth's own Brand Name under the mascot.
const PRESET_STAMP_ARTWORKS = PRESET_MASCOTS.map((preset) => ({
  ...preset,
  url: presetTemplateUrl(preset),
}));

export const BoothSetupPanel: React.FC<BoothSetupPanelProps> = ({
  brand,
  atEvent,
  dataset,
  onDatasetChange,
}) => {
  // Brand-level fields (shared by every event booth of this brand)
  const brandId = brand.id;
  const [boothName, setBoothName] = useState(brand.brand_name);
  const [description, setDescription] = useState(brand.description);
  const [stampImageUrl, setStampImageUrl] = useState(
    atEvent?.booth.resolved_stamp_image_url || brand.default_stamp_image_url || PRESET_STAMP_ARTWORKS[0].url
  );
  const selectedPresetId = matchPresetMascotId(stampImageUrl);
  // The live 1:1 preview: preset artwork + the Brand Name as typed right now.
  const stampPreviewUrl =
    resolveStampImage(stampImageUrl, boothName.trim() || 'Your Brand Name') ?? stampImageUrl;
  // Event-level field (this event only)
  const [boothNumber, setBoothNumber] = useState(atEvent?.booth.booth_number ?? '');
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);

  // Quick-Tap Item Creation / Editing State
  const [newItemName, setNewItemName] = useState('');
  const [newItemPriceRaw, setNewItemPriceRaw] = useState('');
  const [newItemImage, setNewItemImage] = useState<string | null>(null);
  const [newItemStockRaw, setNewItemStockRaw] = useState('');
  // Phase 13: pending stock edits, saved together by "Save Stock Changes".
  const [stockDrafts, setStockDrafts] = useState<StockDrafts>({});
  const [savingStock, setSavingStock] = useState(false);
  const [stockNotice, setStockNotice] = useState<string | null>(null);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editItemName, setEditItemName] = useState('');
  const [editItemPriceRaw, setEditItemPriceRaw] = useState('');
  const [editItemImage, setEditItemImage] = useState<string | null>(null);
  const [itemError, setItemError] = useState<string | null>(null);
  const [itemBusy, setItemBusy] = useState(false);
  // Phase 17b: what an item hands over, and the photo packs it can unlock.
  const [newItemType, setNewItemType] = useState<ItemTypeDraft>(PHYSICAL_ITEM);
  const [editItemType, setEditItemType] = useState<ItemTypeDraft>(PHYSICAL_ITEM);
  const photoPacks = useBoothAlbums(brandId);
  const [creatingPack, setCreatingPack] = useState(false);
  const openNewPackForm = () => {
    setCreatingPack(true);
    document.getElementById('digital-photo-packs')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const boothItems = useMemo(
    () =>
      dataset.tenant_items
        .filter((i) => i.tenant_id === brandId)
        .sort((a, b) => a.sort_order - b.sort_order),
    [dataset.tenant_items, brandId]
  );

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setProfileError(null);
    try {
      const squareDataUrl = await cropImageToSquareDataUrl(file);
      setStampImageUrl(squareDataUrl);
      await soundFeedback.playTapTick();
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : 'Failed to process image.');
    }
  };

  const saveBrand = async (change: UpdateBrandProfileRequest) => {
    const { tenant } = await tenantApi.updateBrandProfile(brandId, change);
    onDatasetChange((prev) => ({ ...prev, tenants: upsertById(prev.tenants, tenant) }));
  };

  const saveBooth = async (boothId: string, change: UpdateBoothProfileRequest) => {
    const { tenant, tenant_event } = await tenantApi.updateBoothProfile(boothId, change);
    onDatasetChange((prev) => ({
      ...prev,
      tenants: upsertById(prev.tenants, tenant),
      tenant_events: upsertById(prev.tenant_events, tenant_event),
    }));
  };

  const handleSaveBoothProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = boothName.trim();
    const cleanNumber = boothNumber.trim().toUpperCase();
    if (cleanName.length < 2) {
      setProfileError('Brand Name must be at least 2 characters.');
      return;
    }
    if (atEvent && !cleanNumber) {
      setProfileError('Booth Number is required (e.g. A-01).');
      return;
    }

    setSavingProfile(true);
    setProfileError(null);
    setProfileNotice(null);

    try {
      const profile = {
        brand_name: cleanName,
        description: description.trim(),
        // Artwork is saved on the brand so every event booth reuses it.
        default_stamp_image_url: stampImageUrl,
      };
      if (atEvent) {
        await saveBooth(atEvent.booth.id, { ...profile, stamp_image_url: null, booth_number: cleanNumber });
      } else {
        await saveBrand(profile);
      }

      await soundFeedback.playSuccessChime(false);
      setProfileNotice(
        atEvent
          ? 'Brand profile, booth number and 1:1 stamp badge saved!'
          : 'Brand profile and 1:1 stamp badge saved!'
      );
    } catch (err) {
      await soundFeedback.playErrorTone(false);
      setProfileError(err instanceof Error ? err.message : 'Could not save booth profile.');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleAddItem = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = newItemName.trim();
    const priceIdr = parseIdrInput(newItemPriceRaw);
    if (!cleanName) {
      setItemError('Item name is required.');
      return;
    }
    if (priceIdr <= 0) {
      setItemError('Price must be greater than Rp 0.');
      return;
    }
    const stockQty = parseStockInput(newItemStockRaw);
    if (stockQty === undefined) {
      setItemError('Stock must be a whole number of 0 or more (blank = Unlimited).');
      return;
    }
    if (newItemType.item_type !== 'physical' && !newItemType.digital_album_id) {
      setItemError(ITEM_NEEDS_ALBUM_MESSAGE);
      return;
    }

    setItemBusy(true);
    setItemError(null);

    try {
      const nextSort =
        boothItems.reduce((max, i) => Math.max(max, i.sort_order), 0) + 1;
      const { item: newItem } = await tenantApi.createBoothItem(brandId, {
        item_name: cleanName,
        price_idr: priceIdr,
        sort_order: nextSort,
        is_active: true,
        ...(newItemImage ? { image_url: newItemImage } : {}),
        ...(stockQty !== null ? { stock_qty: stockQty } : {}),
        ...(newItemType.item_type === 'physical' ? {} : newItemType),
      });

      onDatasetChange((prev) => ({
        ...prev,
        tenant_items: [...prev.tenant_items, newItem],
      }));

      setNewItemName('');
      setNewItemPriceRaw('');
      setNewItemImage(null);
      setNewItemStockRaw('');
      setNewItemType(PHYSICAL_ITEM);
      if (newItem.digital_album_id) void photoPacks.reload();
      await soundFeedback.playTapTick();
    } catch (err) {
      setItemError(err instanceof Error ? err.message : 'Failed to add item.');
    } finally {
      setItemBusy(false);
    }
  };

  const startEditingItem = (item: TenantItem) => {
    setEditingItemId(item.id);
    setEditItemName(item.item_name);
    setEditItemPriceRaw(String(item.price_idr));
    setEditItemImage(item.image_url ?? null);
    setEditItemType({
      item_type: item.item_type ?? 'physical',
      digital_album_id: item.digital_album_id ?? null,
    });
    setItemError(null);
  };

  const handleSaveEditItem = async (itemId: string) => {
    const cleanName = editItemName.trim();
    const priceIdr = parseIdrInput(editItemPriceRaw);
    if (!cleanName || priceIdr <= 0) {
      setItemError('Provide a valid item name and IDR price > 0.');
      return;
    }
    if (editItemType.item_type !== 'physical' && !editItemType.digital_album_id) {
      setItemError(ITEM_NEEDS_ALBUM_MESSAGE);
      return;
    }

    const original = boothItems.find((i) => i.id === itemId);
    const imageChanged = (original?.image_url ?? null) !== editItemImage;
    const typeChanged =
      (original?.item_type ?? 'physical') !== editItemType.item_type ||
      (original?.digital_album_id ?? null) !== editItemType.digital_album_id;

    setItemBusy(true);
    try {
      const { item: updatedItem } = await tenantApi.updateBoothItem(
        brandId,
        itemId,
        {
          item_name: cleanName,
          price_idr: priceIdr,
          // Only send the photo when it changed (null removes it).
          ...(imageChanged ? { image_url: editItemImage } : {}),
          ...(typeChanged ? editItemType : {}),
        }
      );

      onDatasetChange((prev) => ({
        ...prev,
        tenant_items: prev.tenant_items.map((i) =>
          i.id === updatedItem.id ? updatedItem : i
        ),
      }));

      setEditingItemId(null);
      if (original?.digital_album_id || updatedItem.digital_album_id) void photoPacks.reload();
      await soundFeedback.playTapTick();
    } catch (err) {
      setItemError(err instanceof Error ? err.message : 'Failed to update item.');
    } finally {
      setItemBusy(false);
    }
  };

  const handleToggleItemActive = async (item: TenantItem) => {
    const nextActive = !item.is_active;
    const { item: updatedItem } = await tenantApi.updateBoothItem(
      brandId,
      item.id,
      { is_active: nextActive }
    );
    onDatasetChange((prev) => ({
      ...prev,
      tenant_items: prev.tenant_items.map((i) =>
        i.id === updatedItem.id ? updatedItem : i
      ),
    }));
  };

  const pendingStock = useMemo(
    () => pendingStockChanges(boothItems, stockDrafts),
    [boothItems, stockDrafts]
  );

  const editStockDraft = (update: (prev: StockDrafts) => StockDrafts) => {
    setStockNotice(null);
    setStockDrafts(update);
  };

  const handleDiscardStock = () => {
    setStockDrafts({});
    setStockNotice(null);
  };

  /** Persists every pending stock edit; failed rows keep their draft. */
  const handleSaveStockChanges = async () => {
    if (pendingStock.length === 0) return;
    setSavingStock(true);
    setItemError(null);
    setStockNotice(null);
    const results = await Promise.allSettled(
      pendingStock.map((change) =>
        tenantApi.updateBoothItem(brandId, change.id, { stock_qty: change.stock_qty })
      )
    );
    const saved: TenantItem[] = [];
    const failedIds = new Set<string>();
    let firstError: string | null = null;
    results.forEach((res, idx) => {
      if (res.status === 'fulfilled') saved.push(res.value.item);
      else {
        failedIds.add(pendingStock[idx].id);
        firstError ??= res.reason instanceof Error ? res.reason.message : 'Failed to save stock.';
      }
    });
    if (saved.length > 0) {
      const byId = new Map(saved.map((i) => [i.id, i]));
      onDatasetChange((prev) => ({
        ...prev,
        tenant_items: prev.tenant_items.map((i) => byId.get(i.id) ?? i),
      }));
    }
    setStockDrafts((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([id]) => failedIds.has(id)))
    );
    if (firstError) {
      await soundFeedback.playErrorTone(false);
      setItemError(
        saved.length > 0
          ? `Saved ${saved.length} item(s), but ${failedIds.size} failed: ${firstError}`
          : firstError
      );
    } else {
      await soundFeedback.playSuccessChime(false);
      setStockNotice(`Stock saved for ${saved.length} item${saved.length === 1 ? '' : 's'}.`);
    }
    setSavingStock(false);
  };

  const handleDeleteItem = async (itemId: string) => {
    await tenantApi.deleteBoothItem(brandId, itemId);
    if (boothItems.find((i) => i.id === itemId)?.digital_album_id) void photoPacks.reload();
    setStockDrafts((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    onDatasetChange((prev) => ({
      ...prev,
      tenant_items: prev.tenant_items.filter((i) => i.id !== itemId),
    }));
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left: Booth Info & 1:1 Stamp Badge */}
      <section className="rounded-2xl border border-line bg-surface p-4 sm:p-6 lg:col-span-6">
        <div className="flex items-center gap-2.5">
          <Store className="h-5 w-5 shrink-0 text-ink-muted" />
          <div>
            <h2 className="text-lg font-semibold text-ink">Booth Profile &amp; 1:1 Stamp</h2>
            <p className="text-xs text-ink-muted">
              {atEvent
                ? `Buyers spending ≥ ${formatIdr(atEvent.event.min_stamp_spend_idr)} unlock your square stamp artwork. Brand name, description, stamp & menu are shared across all your events; the booth number applies to ${atEvent.event.name} only.`
                : 'Set up once, reuse at every event: your brand name, description, stamp, QRIS and menu.'}
            </p>
          </div>
        </div>

        {profileError && (
          <div className="mt-4 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2 text-xs text-ink">
            {profileError}
          </div>
        )}
        {profileNotice && (
          <div className="mt-4 rounded-xl border border-money/40 bg-money/10 px-3.5 py-2 text-xs text-ink">
            {profileNotice}
          </div>
        )}

        <form onSubmit={handleSaveBoothProfile} className="mt-5 space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className={atEvent ? 'sm:col-span-2' : 'sm:col-span-3'}>
              <label
                htmlFor="setup-booth-name"
                className="mb-1.5 block text-xs font-semibold uppercase tracking-wider text-ink-muted"
              >
                Brand Name
              </label>
              <input
                id="setup-booth-name"
                type="text"
                required
                value={boothName}
                onChange={(e) => setBoothName(e.target.value)}
                className="tm-input w-full px-3.5 py-2 text-sm"
              />
            </div>

            {atEvent ? (
              <div>
                <label
                  htmlFor="setup-booth-num"
                  className="mb-1.5 block text-xs font-semibold uppercase tracking-wider text-ink-muted"
                >
                  Booth No.
                </label>
                <input
                  id="setup-booth-num"
                  type="text"
                  required
                  value={boothNumber}
                  onChange={(e) => setBoothNumber(e.target.value.toUpperCase())}
                  className="tm-input w-full px-3.5 py-2 font-mono text-sm uppercase"
                />
              </div>
            ) : (
              <p className="text-[11px] text-ink-muted sm:col-span-3">
                Event-specific booth number is configured inside each event.
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="setup-booth-desc"
              className="mb-1.5 block text-xs font-semibold uppercase tracking-wider text-ink-muted"
            >
              Description
            </label>
            <textarea
              id="setup-booth-desc"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What merch or commissions does your booth offer?"
              className="tm-input w-full px-3.5 py-2 text-sm"
            />
          </div>

          {/* 1:1 Square Stamp Artwork Cropper & Presets */}
          <div className="rounded-xl border border-line bg-recess p-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                <div className="relative h-24 w-24 shrink-0 overflow-hidden rounded-2xl border border-line-strong bg-surface">
                  <img
                    src={stampPreviewUrl}
                    alt={`1:1 stamp preview for ${boothName.trim() || 'your booth'}`}
                    data-testid="stamp-preview"
                    className="h-full w-full object-cover"
                  />
                  <span className="absolute right-1 top-1 rounded bg-surface/95 px-1.5 py-0.5 text-[9px] font-semibold text-ink-muted">
                    1:1
                  </span>
                </div>
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-ink">
                    Custom 1:1 Stamp Mascot Artwork
                  </p>
                  <p className="text-[11px] text-ink-muted">
                    Any uploaded photo is auto-cropped to a 256&times;256 square stamp badge.
                    Preset mascots show your Brand Name underneath.
                  </p>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-1.5 text-xs font-semibold text-ink transition hover:border-line-strong">
                    <ImagePlus className="h-3.5 w-3.5 text-ink-muted" />
                    <span>Upload Image</span>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={handleImageUpload}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>
            </div>

            <div className="mt-4 border-t border-line pt-3">
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-ink-dim">
                Or Pick a Fallback Preset Mascot
              </p>
              <div className="grid grid-cols-3 gap-2 sm:grid-cols-6" role="radiogroup" aria-label="Preset mascot">
                {PRESET_STAMP_ARTWORKS.map((preset) => {
                  const selected = selectedPresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setStampImageUrl(preset.url)}
                      className={`group flex flex-col items-center gap-1 overflow-hidden rounded-xl border p-1 transition ${
                        selected
                          ? 'border-brand bg-surface ring-2 ring-brand/30'
                          : 'border-line hover:border-line-strong'
                      }`}
                      title={`${preset.label} mascot`}
                    >
                      <img
                        src={preset.url}
                        alt=""
                        className={`aspect-square w-full rounded-lg object-cover transition ${
                          selected ? '' : 'opacity-80 group-hover:opacity-100'
                        }`}
                      />
                      <span
                        className={`text-[11px] font-semibold leading-tight ${
                          selected ? 'text-ink' : 'text-ink-muted'
                        }`}
                      >
                        {preset.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <button
            type="submit"
            disabled={savingProfile}
            className="tm-btn-primary w-full gap-2 px-4 py-2.5 text-sm"
          >
            <Save className="h-4 w-4" />
            <span>{savingProfile ? 'Saving...' : 'Save Booth Settings'}</span>
          </button>
        </form>

        <QrisImageSettings
          tenantId={brandId}
          qrisPayload={brand.qris_payload ?? null}
          onSavePayload={(payload) =>
            atEvent
              ? saveBooth(atEvent.booth.id, { qris_payload: payload })
              : saveBrand({ qris_payload: payload })
          }
        />
      </section>

      {/* Right: Quick-Tap Merchandise Items CRUD */}
      <section className="rounded-2xl border border-line bg-surface p-4 sm:p-6 lg:col-span-6">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <Tag className="h-5 w-5 shrink-0 text-ink-muted" />
            <div>
              <h2 className="text-lg font-semibold text-ink">Quick-Tap POS Catalog</h2>
              <p className="text-xs text-ink-muted">
                1-tap merchandise buttons for your brand, reused at every event. Add an
                optional 1:1 photo per item. Price edits never change past receipts. Stock
                is optional (blank = Unlimited) and only you see it.
              </p>
            </div>
          </div>
          <span className="shrink-0 rounded-full border border-line bg-raised px-2.5 py-0.5 text-xs font-semibold tabular-nums text-ink-muted">
            {boothItems.length} items
          </span>
        </div>

        {itemError && (
          <div className="mt-4 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2 text-xs text-ink">
            {itemError}
          </div>
        )}

        {/* Add Item Form */}
        <form
          onSubmit={handleAddItem}
          className={`mt-5 rounded-xl border border-line bg-recess p-3 ${ITEM_FORM_CLASS}`}
        >
          <input
            type="text"
            value={newItemName}
            onChange={(e) => setNewItemName(e.target.value)}
            placeholder="Item name (e.g. Sticker Pack)"
            aria-label="Item name"
            className="tm-input col-span-2 min-h-[44px] w-full rounded-lg px-3 py-2 text-xs sm:min-h-0 sm:w-auto sm:min-w-[8rem] sm:flex-[3]"
          />
          <div className="col-span-2 flex items-center gap-2 sm:contents">
            <div className="shrink-0 sm:-order-1">
              <SquareImagePicker
                value={newItemImage}
                onChange={setNewItemImage}
                label={newItemName.trim() || 'new item'}
                disabled={itemBusy}
                sizeClassName="h-11 w-11 sm:h-9 sm:w-9"
                onError={setItemError}
              />
            </div>
            <IdrInput
              aria-label="Item price"
              value={newItemPriceRaw ? parseIdrInput(newItemPriceRaw) : null}
              onValueChange={(v) => setNewItemPriceRaw(v === null ? '' : String(v))}
              placeholder="15.000"
              className="min-h-[44px] min-w-0 flex-1 sm:min-h-0 sm:min-w-[7rem] sm:flex-[2]"
            />
          </div>
          <input
            type="text"
            inputMode="numeric"
            value={newItemStockRaw}
            onChange={(e) => setNewItemStockRaw(e.target.value.replace(/[^\d]/g, ''))}
            placeholder="Stock: ∞"
            aria-label="Stock (optional, blank = Unlimited)"
            title="Optional stock count. Leave blank for Unlimited."
            className="tm-input min-h-[44px] w-full min-w-0 rounded-lg px-3 py-2 text-xs tabular-nums sm:min-h-0 sm:w-24 sm:shrink-0"
          />
          <button
            type="submit"
            disabled={itemBusy}
            className="tm-btn-primary order-last col-span-2 min-h-[44px] gap-1 rounded-lg px-3 py-2 text-xs sm:order-none sm:min-h-0 sm:shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            Add
          </button>
          <ItemTypeFields
            label="New item"
            value={newItemType}
            onChange={setNewItemType}
            albums={photoPacks.albums}
            disabled={itemBusy}
            onCreateAlbum={openNewPackForm}
          />
        </form>

        {/* Catalog List */}
        <div className="mt-4 space-y-2">
          {boothItems.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line py-8 text-center text-xs text-ink-muted">
              <Sparkles className="mx-auto mb-2 h-5 w-5 text-ink-dim" />
              Add your first quick-tap item above for faster checkout queues!
            </div>
          ) : (
            boothItems.map((item) => {
              const isEditing = editingItemId === item.id;
              const stockValue = effectiveStock(item, stockDrafts);
              const stockDirty = pendingStock.some((c) => c.id === item.id);
              return (
                <div
                  key={item.id}
                  className={`space-y-2 rounded-xl border px-3.5 py-2.5 transition ${
                    stockDirty
                      ? 'border-brand/50 bg-recess'
                      : item.is_active
                        ? 'border-line bg-recess'
                        : 'border-dashed border-line-strong bg-recess'
                  }`}
                >
                  {isEditing ? (
                    <div className={`w-full ${ITEM_FORM_CLASS}`}>
                      <input
                        type="text"
                        value={editItemName}
                        onChange={(e) => setEditItemName(e.target.value)}
                        aria-label="Edit item name"
                        className="tm-input col-span-2 min-h-[44px] w-full rounded-lg px-2.5 py-1.5 text-xs sm:min-h-0 sm:w-auto sm:flex-1"
                      />
                      <div className="col-span-2 flex items-center gap-2 sm:contents">
                        <div className="shrink-0 sm:-order-1">
                          <SquareImagePicker
                            value={editItemImage}
                            onChange={setEditItemImage}
                            label={editItemName.trim() || item.item_name}
                            disabled={itemBusy}
                            sizeClassName="h-11 w-11 sm:h-8 sm:w-8"
                            onError={setItemError}
                          />
                        </div>
                        <IdrInput
                          aria-label="Edit item price"
                          value={editItemPriceRaw ? parseIdrInput(editItemPriceRaw) : null}
                          onValueChange={(v) => setEditItemPriceRaw(v === null ? '' : String(v))}
                          className="min-h-[44px] min-w-0 flex-1 sm:min-h-0 sm:w-36 sm:flex-none"
                          inputClassName="py-1.5"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleSaveEditItem(item.id)}
                        className={`${EDIT_BUTTON_CLASS} bg-brand text-on-brand hover:bg-brand-hover`}
                        aria-label="Save item edit"
                      >
                        <Check className="h-3.5 w-3.5" />
                        <span className="sm:hidden">Save</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingItemId(null)}
                        className={`${EDIT_BUTTON_CLASS} border border-line bg-raised text-ink-muted hover:text-ink`}
                        aria-label="Cancel item edit"
                      >
                        <X className="h-3.5 w-3.5" />
                        <span className="sm:hidden">Cancel</span>
                      </button>
                      <ItemTypeFields
                        label="Edit item"
                        value={editItemType}
                        onChange={setEditItemType}
                        albums={photoPacks.albums}
                        disabled={itemBusy}
                        onCreateAlbum={openNewPackForm}
                        typeClassName="col-span-2"
                      />
                    </div>
                  ) : (
                    /* Top row: photo + name + price (shrinks), actions pinned right */
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        {item.image_url ? (
                          <img
                            src={item.image_url}
                            alt=""
                            className={`h-9 w-9 shrink-0 rounded-lg border border-line object-cover ${item.is_active ? '' : 'opacity-50 grayscale'}`}
                          />
                        ) : (
                          <span
                            aria-hidden="true"
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-dim/60"
                          >
                            <ImageIcon className="h-4 w-4" />
                          </span>
                        )}
                        <div className="min-w-0">
                          <p className={`truncate text-sm font-semibold ${item.is_active ? 'text-ink' : 'text-ink-muted line-through decoration-ink-dim'}`}>
                            {item.item_name}
                          </p>
                          <p className="flex flex-wrap items-center gap-x-1.5 text-xs font-medium tabular-nums text-ink-muted">
                            {formatIdr(item.price_idr)}
                            {itemTypeTag(item.item_type) && (
                              <span className="rounded-md bg-accent-soft px-1.5 py-px text-[10px] font-semibold text-accent-strong">
                                {itemTypeTag(item.item_type)}
                              </span>
                            )}
                          </p>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => void handleToggleItemActive(item)}
                          title={item.is_active ? 'Shown on the POS. Tap to hide.' : 'Hidden from the POS. Tap to show.'}
                          className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                            item.is_active
                              ? 'text-ink-dim hover:bg-raised hover:text-ink-muted'
                              : 'border border-line-strong bg-raised text-ink hover:border-ink-dim'
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`h-1.5 w-1.5 rounded-full ${item.is_active ? 'bg-ink-dim' : 'bg-transparent ring-1 ring-ink-muted'}`}
                          />
                          {item.is_active ? 'Active' : 'Hidden'}
                        </button>
                        <button
                          type="button"
                          onClick={() => startEditingItem(item)}
                          className="rounded-lg p-1.5 text-ink-dim hover:bg-raised hover:text-ink"
                          aria-label={`Edit ${item.item_name}`}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteItem(item.id)}
                          className="rounded-lg p-1.5 text-ink-dim hover:bg-danger/10 hover:text-danger"
                          aria-label={`Delete ${item.item_name}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Bottom row: same shape on every item, whatever the digit count */}
                  <ItemStockControl
                    item={item}
                    value={stockValue}
                    dirty={stockDirty}
                    disabled={savingStock}
                    onStep={(delta) => editStockDraft((prev) => stepStockDraft(prev, item, delta))}
                    onType={(raw) => editStockDraft((prev) => typeStockDraft(prev, item, raw))}
                    onUnlimited={() => editStockDraft((prev) => setStockDraft(prev, item, null))}
                  />
                </div>
              );
            })
          )}
        </div>

        {/* Stock footer: drafts only persist here */}
        {boothItems.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
            <p
              role="status"
              aria-live="polite"
              className={`mr-auto min-w-0 text-xs ${stockNotice ? 'text-success-300' : 'text-ink-muted'}`}
            >
              {stockNotice ??
                (pendingStock.length > 0
                  ? `${pendingStock.length} unsaved stock change${pendingStock.length === 1 ? '' : 's'}`
                  : 'Stock edits are saved together.')}
            </p>
            {pendingStock.length > 0 && (
              <button
                type="button"
                onClick={handleDiscardStock}
                disabled={savingStock}
                className="tm-btn-ghost rounded-xl px-3 py-2.5 text-sm"
              >
                Discard
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleSaveStockChanges()}
              disabled={pendingStock.length === 0 || savingStock}
              className="tm-btn-primary gap-2 px-4 py-2.5 text-sm"
            >
              <Save className="h-4 w-4" />
              {savingStock ? 'Saving…' : 'Save Stock Changes'}
            </button>
          </div>
        )}
      </section>

      <DigitalPackManager
        tenantId={brandId}
        packs={photoPacks}
        creating={creatingPack}
        onCreatingChange={setCreatingPack}
      />

      {/* At an event these are on the Supporters tab, next to the board they change. */}
      {!atEvent && <BrandFanmeetSettings tenantId={brandId} onDatasetChange={onDatasetChange} />}
    </div>
  );
};