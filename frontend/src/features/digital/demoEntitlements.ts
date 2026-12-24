/**
 * Demo Mode mirror of backend/app/digital/entitlements.py: a completed sale (or
 * a claimed walk-up receipt) unlocks its photo packs, a void or a revoked claim
 * takes them away again.
 */
import { createUuid } from '../../services/api/localStore';
import type { DemoSeedDataset, DigitalEntitlement, TenantItem, Transaction } from '../../types/types';
import type { UnlockedAlbum } from './digitalContracts';

/** The photo pack one unit of this menu item unlocks, or null for plain merch. */
export function soldAlbumId(item: Pick<TenantItem, 'item_type' | 'digital_album_id'>): string | null {
  return item.item_type === 'digital' || item.item_type === 'bundle' ? item.digital_album_id ?? null : null;
}

type PackTables = Pick<DemoSeedDataset, 'digital_albums' | 'digital_entitlements'>;

/** Unlock every pack on the sale's receipt for `userId`. */
export function demoGrantForSale(
  ds: PackTables,
  sale: Transaction,
  userId: string,
  nowIso: string
): { entitlements: DigitalEntitlement[]; unlocked: UnlockedAlbum[] } {
  const albumIds = new Set<string>();
  for (const line of sale.items) if (line.digital_album_id) albumIds.add(line.digital_album_id);

  let entitlements = ds.digital_entitlements;
  for (const albumId of albumIds) {
    const granted = { user_id: userId, granted_at: nowIso, revoked_at: null };
    // One row per (sale, album): a receipt claimed again after a revoke moves to its new owner.
    const existing = entitlements.find((e) => e.transaction_id === sale.id && e.album_id === albumId);
    entitlements = existing
      ? entitlements.map((e) => (e === existing ? { ...e, ...granted } : e))
      : [
          ...entitlements,
          {
            id: createUuid(),
            album_id: albumId,
            booth_id: sale.tenant_event_id,
            event_id: sale.event_id,
            transaction_id: sale.id,
            ...granted,
          },
        ];
  }
  return { entitlements, unlocked: demoUnlockedBySale({ ...ds, digital_entitlements: entitlements }, sale.id) };
}

/** What a sale unlocked and still unlocks, for receipts that are shown again. */
export function demoUnlockedBySale(ds: PackTables, transactionId: string): UnlockedAlbum[] {
  return ds.digital_entitlements
    .filter((e) => e.transaction_id === transactionId && e.revoked_at === null)
    .flatMap((e) => ds.digital_albums.find((a) => a.id === e.album_id) ?? [])
    .map((album) => ({ album_id: album.id, title: album.title }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

export function demoRevokeForSale(ds: PackTables, transactionId: string, nowIso: string): DigitalEntitlement[] {
  return ds.digital_entitlements.map((e) =>
    e.transaction_id === transactionId && e.revoked_at === null ? { ...e, revoked_at: nowIso } : e
  );
}
