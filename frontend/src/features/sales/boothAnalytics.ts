// ============================================================================
// BOOTH ANALYTICS (pure; drives BoothAnalyticsPanel)
//
// Every metric is computed from one list of COMPLETED transactions, so KPI
// totals, the hourly chart, the peak hour and top-selling items always agree.
// Hours are bucketed in the event's wall-clock time zone, never the browser's,
// so a cashier laptop set to another zone (or UTC) shows the same hours.
// ============================================================================

import type { Transaction } from '../../types/types';

/** All RallyPOS events run in Indonesia Western Time. */
export const EVENT_TIME_ZONE = 'Asia/Jakarta';
export const EVENT_TIME_ZONE_LABEL = 'WIB';

const hourFormatterCache = new Map<string, Intl.DateTimeFormat>();

function hourFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = hourFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });
    hourFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/** 0-23 hour of `iso` on the wall clock of `timeZone`. */
export function hourInTimeZone(iso: string, timeZone: string = EVENT_TIME_ZONE): number {
  const part = hourFormatter(timeZone)
    .formatToParts(new Date(iso))
    .find((p) => p.type === 'hour');
  return Number.parseInt(part?.value ?? '0', 10) % 24;
}

/** "HH:MM" in the event time zone (receipts, order feeds). */
export function formatEventClock(iso: string, timeZone: string = EVENT_TIME_ZONE): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));
}

export function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

export interface HourlyBucket {
  hour: number;
  hourLabel: string;
  orders: number;
  salesIdr: number;
}

export interface TopSellingItem {
  key: string;
  name: string;
  isCustom: boolean;
  quantity: number;
  revenueIdr: number;
  orders: number;
  revenueSharePct: number;
}

export interface BoothAnalytics {
  totalSalesIdr: number;
  totalOrders: number;
  voidedCount: number;
  avgOrderIdr: number;
  totalBuyers: number;
  repeatBuyers: number;
  repeatBuyerRatePct: number;
  /** Contiguous hours from the first to the last sale (zero-filled). */
  hourlySeries: HourlyBucket[];
  peakHour: HourlyBucket | null;
  topItems: TopSellingItem[];
}

export function computeBoothAnalytics(
  transactions: readonly Transaction[],
  scope: { eventId: string; tenantEventId: string },
  options: { timeZone?: string; topItemsLimit?: number } = {}
): BoothAnalytics {
  const timeZone = options.timeZone ?? EVENT_TIME_ZONE;
  const boothTxs = transactions.filter(
    (tx) => tx.event_id === scope.eventId && tx.tenant_event_id === scope.tenantEventId
  );
  const completed = boothTxs.filter((tx) => tx.status === 'completed');

  const totalSalesIdr = completed.reduce((sum, tx) => sum + tx.actual_amount_idr, 0);
  const totalOrders = completed.length;

  // Unclaimed walk-up sales count as orders but not as (repeat) buyers.
  const ordersPerBuyer = new Map<string, number>();
  for (const tx of completed) {
    if (tx.participant_id === null) continue;
    ordersPerBuyer.set(tx.participant_id, (ordersPerBuyer.get(tx.participant_id) ?? 0) + 1);
  }
  const totalBuyers = ordersPerBuyer.size;
  const repeatBuyers = [...ordersPerBuyer.values()].filter((n) => n >= 2).length;

  // Hourly buckets in the event time zone, zero-filled between first and last
  // hour so every bar sits on its own axis label.
  const byHour = new Map<number, HourlyBucket>();
  for (const tx of completed) {
    const hour = hourInTimeZone(tx.created_at, timeZone);
    const bucket = byHour.get(hour) ?? { hour, hourLabel: hourLabel(hour), orders: 0, salesIdr: 0 };
    bucket.orders += 1;
    bucket.salesIdr += tx.actual_amount_idr;
    byHour.set(hour, bucket);
  }
  const hours = [...byHour.keys()].sort((a, b) => a - b);
  const hourlySeries: HourlyBucket[] =
    hours.length === 0
      ? []
      : Array.from({ length: hours[hours.length - 1] - hours[0] + 1 }, (_, i) => {
          const hour = hours[0] + i;
          return byHour.get(hour) ?? { hour, hourLabel: hourLabel(hour), orders: 0, salesIdr: 0 };
        });

  // Busiest hour by orders; ties go to higher sales, then the earlier hour.
  const peakHour = hourlySeries.reduce<HourlyBucket | null>((best, cur) => {
    if (cur.orders === 0) return best;
    if (!best) return cur;
    if (cur.orders !== best.orders) return cur.orders > best.orders ? cur : best;
    return cur.salesIdr > best.salesIdr ? cur : best;
  }, null);

  // Top-selling items from immutable receipt lines (voided sales excluded).
  const items = new Map<string, Omit<TopSellingItem, 'revenueSharePct'>>();
  for (const tx of completed) {
    const seenInOrder = new Set<string>();
    for (const line of tx.items) {
      const isCustom = line.tenant_item_id === null;
      const key = isCustom
        ? `custom:${line.item_name_snapshot.trim().toLowerCase()}`
        : `item:${line.tenant_item_id}`;
      const row = items.get(key) ?? {
        key,
        name: line.item_name_snapshot,
        isCustom,
        quantity: 0,
        revenueIdr: 0,
        orders: 0,
      };
      row.quantity += line.quantity;
      row.revenueIdr += line.subtotal_idr;
      if (!seenInOrder.has(key)) {
        row.orders += 1;
        seenInOrder.add(key);
      }
      // Latest snapshot name wins (menu items can be renamed between sales).
      row.name = line.item_name_snapshot;
      items.set(key, row);
    }
  }
  const itemsRevenue = [...items.values()].reduce((sum, row) => sum + row.revenueIdr, 0);
  const topItems: TopSellingItem[] = [...items.values()]
    .sort(
      (a, b) =>
        b.quantity - a.quantity || b.revenueIdr - a.revenueIdr || a.name.localeCompare(b.name)
    )
    .slice(0, options.topItemsLimit ?? 10)
    .map((row) => ({
      ...row,
      revenueSharePct: itemsRevenue > 0 ? Math.round((row.revenueIdr / itemsRevenue) * 100) : 0,
    }));

  return {
    totalSalesIdr,
    totalOrders,
    voidedCount: boothTxs.length - completed.length,
    avgOrderIdr: totalOrders > 0 ? Math.round(totalSalesIdr / totalOrders) : 0,
    totalBuyers,
    repeatBuyers,
    repeatBuyerRatePct: totalBuyers > 0 ? Math.round((repeatBuyers / totalBuyers) * 100) : 0,
    hourlySeries,
    peakHour,
    topItems,
  };
}
