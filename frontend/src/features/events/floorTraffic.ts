/**
 * Floor Traffic Radar rows. The booth list starts from the REGISTERED booths,
 * so one without a confirmed sale is there with zeros: mirror of
 * backend/app/events/routes/floor_traffic.py.
 */
import { buildEventBooths, isOrganizerOwnedBooth } from '../../lib/booths';
import type { EventBooth, Tenant, TenantEvent, Transaction, User } from '../../types/types';
import type { FloorTrafficBooth } from './eventContracts';

interface FloorTrafficSource {
  tenants: Tenant[];
  tenant_events: TenantEvent[];
  transactions: readonly Pick<
    Transaction,
    'tenant_event_id' | 'status' | 'participant_id' | 'actual_amount_idr' | 'created_at'
  >[];
}

const byColdest = (a: FloorTrafficBooth, b: FloorTrafficBooth): number =>
  a.unique_buyers - b.unique_buyers ||
  a.order_count - b.order_count ||
  a.total_revenue_idr - b.total_revenue_idr ||
  a.booth_number.toLowerCase().localeCompare(b.booth_number.toLowerCase());

/** Every booth of the event with its completed sales, coldest first. */
export function computeFloorTraffic(
  source: FloorTrafficSource,
  eventId: string,
  usersById: ReadonlyMap<string, Pick<User, 'roles' | 'event_roles'>>
): FloorTrafficBooth[] {
  const sales = new Map<string, FloorTrafficSource['transactions'][number][]>();
  for (const tx of source.transactions) {
    if (tx.status !== 'completed') continue;
    const list = sales.get(tx.tenant_event_id);
    if (list) list.push(tx);
    else sales.set(tx.tenant_event_id, [tx]);
  }
  return buildEventBooths(source, eventId)
    .map((booth): FloorTrafficBooth => {
      const own = sales.get(booth.id) ?? [];
      return {
        tenant_event_id: booth.id,
        tenant_id: booth.tenant_id,
        booth_number: booth.booth_number,
        brand_name: booth.brand_name,
        is_organizer_booth: isOrganizerOwnedBooth(booth, source.tenants, usersById),
        order_count: own.length,
        unique_buyers: new Set(own.flatMap((tx) => tx.participant_id ?? [])).size,
        total_revenue_idr: own.reduce((sum, tx) => sum + tx.actual_amount_idr, 0),
        last_sale_at: own.reduce<string | null>(
          (last, tx) => (last === null || Date.parse(tx.created_at) > Date.parse(last) ? tx.created_at : last),
          null
        ),
      };
    })
    .sort(byColdest);
}

/** A radar row: the counts, plus the booth's bounty flags once this device has them. */
export interface RadarRow extends FloorTrafficBooth {
  booth: EventBooth | null;
}

export function radarRows(traffic: readonly FloorTrafficBooth[], booths: readonly EventBooth[]): RadarRow[] {
  const byId = new Map(booths.map((b) => [b.id, b]));
  return traffic.map((row) => ({ ...row, booth: byId.get(row.tenant_event_id) ?? null }));
}

export const isColdBooth = (row: Pick<FloorTrafficBooth, 'order_count'>): boolean => row.order_count === 0;
