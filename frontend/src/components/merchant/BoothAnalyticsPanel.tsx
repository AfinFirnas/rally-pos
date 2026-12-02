import React, { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  Award,
  BarChart3,
  Clock,
  Crown,
  Lock,
  Repeat,
  ShoppingBag,
  TrendingUp,
} from 'lucide-react';
import { formatIdr } from '../../lib/ledgerEngine';
import { computeBoothAnalytics, EVENT_TIME_ZONE_LABEL } from '../../lib/boothAnalytics';
import type { ClientDataset, Event, EventBooth } from '../../types/types';

interface BoothAnalyticsPanelProps {
  event: Event;
  booth: EventBooth;
  dataset: ClientDataset;
}

export const BoothAnalyticsPanel: React.FC<BoothAnalyticsPanelProps> = ({
  event,
  booth,
  dataset,
}) => {
  const [chartMetric, setChartMetric] = useState<'salesIdr' | 'orders'>('salesIdr');

  // One completed-only source for every number on this page (voids excluded),
  // with hours bucketed in event time (WIB) rather than the browser's zone.
  const analytics = useMemo(
    () =>
      computeBoothAnalytics(dataset.transactions, {
        eventId: event.id,
        tenantEventId: booth.id,
      }),
    [dataset.transactions, event.id, booth.id]
  );
  const peak = analytics.peakHour;

  return (
    <div className="space-y-6">
      {/* Scope & Truth Header */}
      <div className="sky-glass flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-ink">
            {booth.brand_name} &mdash; Event Analytics
          </h2>
          <p className="text-xs text-ink-muted">
            Strictly scoped to <strong>{event.name}</strong> ({booth.booth_number}).
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-muted">
          <Lock className="h-3.5 w-3.5" />
          Real Booth Sales &middot; Private
        </span>
      </div>

      {/* 4 Core KPI Cards: compact 2x2 below sm */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <div className="min-w-0 rounded-2xl border border-line bg-surface p-3 sm:p-5">
          <div className="flex items-start justify-between gap-1.5 text-[11px] font-semibold uppercase leading-tight tracking-wider text-ink-muted sm:items-center sm:text-xs">
            <span>Total Event Sales</span>
            <TrendingUp className="h-4 w-4 shrink-0 text-ink-dim" />
          </div>
          <p className="mt-2 whitespace-nowrap text-lg font-semibold tabular-nums text-money sm:text-2xl">
            {formatIdr(analytics.totalSalesIdr)}
          </p>
          <p className="mt-1 text-[11px] leading-snug tabular-nums text-ink-dim sm:text-xs">
            Exact unmultiplied IDR earned at this booth
          </p>
        </div>

        <div className="min-w-0 rounded-2xl border border-line bg-surface p-3 sm:p-5">
          <div className="flex items-start justify-between gap-1.5 text-[11px] font-semibold uppercase leading-tight tracking-wider text-ink-muted sm:items-center sm:text-xs">
            <span>Total Orders</span>
            <ShoppingBag className="h-4 w-4 shrink-0 text-ink-dim" />
          </div>
          <p className="mt-2 whitespace-nowrap text-lg font-semibold tabular-nums text-ink sm:text-2xl">
            {analytics.totalOrders}
          </p>
          <p className="mt-1 text-[11px] leading-snug tabular-nums text-ink-dim sm:text-xs">
            {analytics.voidedCount > 0
              ? `Completed only · ${analytics.voidedCount} voided excluded`
              : 'No voided orders'}
          </p>
        </div>

        <div className="min-w-0 rounded-2xl border border-line bg-surface p-3 sm:p-5">
          <div className="flex items-start justify-between gap-1.5 text-[11px] font-semibold uppercase leading-tight tracking-wider text-ink-muted sm:items-center sm:text-xs">
            <span>Avg Transaction Size</span>
            <Award className="h-4 w-4 shrink-0 text-ink-dim" />
          </div>
          <p className="mt-2 whitespace-nowrap text-lg font-semibold tabular-nums text-ink sm:text-2xl">
            {formatIdr(analytics.avgOrderIdr)}
          </p>
          <p className="mt-1 text-[11px] leading-snug tabular-nums text-ink-dim sm:text-xs">
            Across {analytics.totalBuyers} total {analytics.totalBuyers === 1 ? 'visitor' : 'visitors'}
          </p>
        </div>

        <div className="min-w-0 rounded-2xl border border-line bg-surface p-3 sm:p-5">
          <div className="flex items-start justify-between gap-1.5 text-[11px] font-semibold uppercase leading-tight tracking-wider text-ink-muted sm:items-center sm:text-xs">
            <span>Repeat-Visitor Rate</span>
            <Repeat className="h-4 w-4 shrink-0 text-ink-dim" />
          </div>
          <p className="mt-2 whitespace-nowrap text-lg font-semibold tabular-nums text-ink sm:text-2xl">
            {analytics.repeatBuyerRatePct}%
          </p>
          <p className="mt-1 text-[11px] leading-snug tabular-nums text-ink-dim sm:text-xs">
            {analytics.repeatBuyers} of {analytics.totalBuyers} visitors returned
          </p>
        </div>
      </div>

      {/* Hourly Peak Traffic Recharts Bar Chart */}
      <div className="rounded-2xl border border-line bg-surface p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-5 w-5 text-ink-muted" />
            <div>
              <h3 className="text-base font-semibold text-ink">
                Hourly Peak Traffic
              </h3>
              {peak && (
                <p className="flex flex-wrap items-center gap-1 text-xs tabular-nums text-ink-muted">
                  <Clock className="h-3 w-3 text-ink-dim" />
                  Peak hour:{' '}
                  <strong className="font-semibold text-ink">
                    {peak.hourLabel} {EVENT_TIME_ZONE_LABEL}
                  </strong>{' '}
                  ({peak.orders} {peak.orders === 1 ? 'order' : 'orders'} &middot;{' '}
                  {formatIdr(peak.salesIdr)})
                </p>
              )}
            </div>
          </div>

          <div className="tm-seg" role="group" aria-label="Chart metric">
            <button
              type="button"
              onClick={() => setChartMetric('salesIdr')}
              aria-pressed={chartMetric === 'salesIdr'}
              className={`tm-seg-btn min-h-[28px] px-3 ${chartMetric === 'salesIdr' ? 'tm-seg-btn-active' : ''}`}
            >
              Sales (IDR)
            </button>
            <button
              type="button"
              onClick={() => setChartMetric('orders')}
              aria-pressed={chartMetric === 'orders'}
              className={`tm-seg-btn min-h-[28px] px-3 ${chartMetric === 'orders' ? 'tm-seg-btn-active' : ''}`}
            >
              Order Count
            </button>
          </div>
        </div>

        <div className="mt-6 h-72 w-full">
          {analytics.hourlySeries.length === 0 ? (
            <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-line text-xs text-ink-dim">
              Complete your first booth transaction to plot hourly traffic.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={analytics.hourlySeries}
                margin={{ top: 10, right: 12, left: 8, bottom: 4 }}
              >
                <CartesianGrid stroke="var(--chart-grid)" vertical={false} />
                <XAxis
                  dataKey="hourLabel"
                  stroke="var(--text-muted)"
                  tick={{ fill: 'var(--text-secondary)' }}
                  fontSize={12}
                  tickLine={false}
                  axisLine={{ stroke: 'var(--border-strong)' }}
                  interval={0}
                />
                <YAxis
                  stroke="var(--text-muted)"
                  tick={{ fill: 'var(--text-secondary)' }}
                  fontSize={11}
                  tickLine={false}
                  axisLine={false}
                  allowDecimals={false}
                  tickFormatter={(val: number) =>
                    chartMetric === 'salesIdr'
                      ? `${Math.round(val / 1000)}k`
                      : String(val)
                  }
                />
                <Tooltip
                  cursor={{ fill: 'var(--chart-cursor)' }}
                  contentStyle={{
                    backgroundColor: 'var(--bg-surface-1)',
                    borderColor: 'var(--border-strong)',
                    borderRadius: '0.75rem',
                    fontSize: '12px',
                    color: 'var(--text-primary)',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                  labelStyle={{ color: 'var(--text-secondary)' }}
                  itemStyle={{ color: 'var(--text-primary)' }}
                  labelFormatter={(label: unknown) => {
                    const startLabel = String(label ?? '');
                    return `${startLabel}–${startLabel.slice(0, 2)}:59 ${EVENT_TIME_ZONE_LABEL}`;
                  }}
                  formatter={(value: unknown) => {
                    const num = typeof value === 'number' ? value : Number(value ?? 0);
                    return chartMetric === 'salesIdr'
                      ? [formatIdr(num), 'Real Sales']
                      : [`${num} orders`, 'Orders'];
                  }}
                />
                <Bar
                  dataKey={chartMetric}
                  // Theme-calibrated fills: the sky's accent for sales, a muted
                  // emerald (teal on Morning Haze) for order counts.
                  fill={chartMetric === 'salesIdr' ? 'var(--chart-bar)' : 'var(--chart-bar-alt)'}
                  radius={[6, 6, 0, 0]}
                  maxBarSize={56}
                />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
        <p className="mt-2 text-[11px] text-ink-dim">
          Hours shown in event time ({EVENT_TIME_ZONE_LABEL}). Voided orders are excluded.
        </p>
      </div>

      {/* Top-Selling Items (transaction_items of completed sales). Orders column is sm+. */}
      <div className="rounded-2xl border border-line bg-surface p-4 sm:p-6">
        <div className="flex items-center gap-2">
          <Crown className="h-5 w-5 text-ink-muted" />
          <div>
            <h3 className="text-base font-semibold text-ink">Top-Selling Items</h3>
            <p className="text-xs text-ink-muted">
              From itemized receipts of completed sales (voided orders excluded).
            </p>
          </div>
        </div>

        {analytics.topItems.length === 0 ? (
          <p className="mt-4 rounded-xl border border-dashed border-line p-6 text-center text-xs text-ink-dim">
            No items sold yet.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-line text-[11px] uppercase tracking-wider text-ink-dim">
                  <th className="py-2 pr-3">#</th>
                  <th className="py-2 pr-3">Item</th>
                  <th className="py-2 pr-3 text-right">Qty Sold</th>
                  <th className="hidden py-2 pr-3 text-right sm:table-cell">Orders</th>
                  <th className="py-2 pr-3 text-right">Revenue</th>
                  <th className="py-2 text-right">Share</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {analytics.topItems.map((item, index) => (
                  <tr key={item.key}>
                    <td className="py-2 pr-3 text-ink-dim">{index + 1}</td>
                    <td className="py-2 pr-3">
                      <span className="break-words font-semibold text-ink">{item.name}</span>
                      {/* Lets the keypad pill wrap under the name on narrow screens */}
                      <wbr />
                      {item.isCustom && (
                        <span className="ml-1.5 rounded border border-line bg-raised px-1.5 py-0.5 text-[10px] text-ink-muted">
                          keypad
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-right font-semibold text-ink">
                      {item.quantity}
                    </td>
                    <td className="hidden py-2 pr-3 text-right text-ink-muted sm:table-cell">{item.orders}</td>
                    <td className="whitespace-nowrap py-2 pr-3 text-right font-semibold tabular-nums text-ink">
                      {formatIdr(item.revenueIdr)}
                    </td>
                    <td className="py-2 text-right">
                      <div className="ml-auto flex w-16 items-center justify-end gap-1.5 sm:w-24 sm:gap-2">
                        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-recess">
                          <div
                            className="h-full rounded-full bg-brand"
                            style={{ width: `${item.revenueSharePct}%` }}
                          />
                        </div>
                        <span className="w-8 text-ink-dim">{item.revenueSharePct}%</span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};