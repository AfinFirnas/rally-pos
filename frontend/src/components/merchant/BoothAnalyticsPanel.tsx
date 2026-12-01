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
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-bold text-white">
            {booth.brand_name} &mdash; Event Analytics
          </h2>
          <p className="text-xs text-slate-400">
            Strictly scoped to <strong>{event.name}</strong> ({booth.booth_number}).
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-300">
          <Lock className="h-3.5 w-3.5" />
          Real Booth Sales &middot; Private
        </span>
      </div>

      {/* 4 Core KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-slate-800 bg-slate-900/85 p-5">
          <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-400">
            <span>Total Event Sales</span>
            <TrendingUp className="h-4 w-4 text-emerald-400" />
          </div>
          <p className="mt-2 text-2xl font-extrabold text-emerald-300">
            {formatIdr(analytics.totalSalesIdr)}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Exact unmultiplied IDR earned at this booth
          </p>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-slate-900/85 p-5">
          <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-400">
            <span>Total Orders</span>
            <ShoppingBag className="h-4 w-4 text-indigo-400" />
          </div>
          <p className="mt-2 text-2xl font-extrabold text-white">
            {analytics.totalOrders}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {analytics.voidedCount > 0
              ? `Completed only · ${analytics.voidedCount} voided excluded`
              : 'No voided orders'}
          </p>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-slate-900/85 p-5">
          <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-400">
            <span>Avg Transaction Size</span>
            <Award className="h-4 w-4 text-amber-400" />
          </div>
          <p className="mt-2 text-2xl font-extrabold text-amber-300">
            {formatIdr(analytics.avgOrderIdr)}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Across {analytics.totalBuyers} total {analytics.totalBuyers === 1 ? 'buyer' : 'buyers'}
          </p>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-slate-900/85 p-5">
          <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-400">
            <span>Repeat-Buyer Rate</span>
            <Repeat className="h-4 w-4 text-sky-400" />
          </div>
          <p className="mt-2 text-2xl font-extrabold text-sky-300">
            {analytics.repeatBuyerRatePct}%
          </p>
          <p className="mt-1 text-xs text-slate-400">
            {analytics.repeatBuyers} of {analytics.totalBuyers} buyers returned
          </p>
        </div>
      </div>

      {/* Hourly Peak Traffic Recharts Bar Chart */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/85 p-6 shadow-xl">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-5 w-5 text-indigo-400" />
            <div>
              <h3 className="text-base font-bold text-white">
                Hourly Peak Traffic
              </h3>
              {peak && (
                <p className="flex flex-wrap items-center gap-1 text-xs text-slate-400">
                  <Clock className="h-3 w-3 text-amber-400" />
                  Peak hour:{' '}
                  <strong className="text-white">
                    {peak.hourLabel} {EVENT_TIME_ZONE_LABEL}
                  </strong>{' '}
                  ({peak.orders} {peak.orders === 1 ? 'order' : 'orders'} &middot;{' '}
                  {formatIdr(peak.salesIdr)})
                </p>
              )}
            </div>
          </div>

          <div className="inline-flex rounded-xl border border-slate-700 bg-slate-950 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setChartMetric('salesIdr')}
              className={`rounded-lg px-3 py-1 font-semibold transition ${
                chartMetric === 'salesIdr'
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Sales (IDR)
            </button>
            <button
              type="button"
              onClick={() => setChartMetric('orders')}
              className={`rounded-lg px-3 py-1 font-semibold transition ${
                chartMetric === 'orders'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Order Count
            </button>
          </div>
        </div>

        <div className="mt-6 h-72 w-full">
          {analytics.hourlySeries.length === 0 ? (
            <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-slate-800 text-xs text-slate-500">
              Complete your first booth transaction to plot hourly traffic.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={analytics.hourlySeries}
                margin={{ top: 10, right: 12, left: 8, bottom: 4 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                <XAxis
                  dataKey="hourLabel"
                  stroke="#94a3b8"
                  fontSize={12}
                  tickLine={false}
                  axisLine={{ stroke: '#334155' }}
                  interval={0}
                />
                <YAxis
                  stroke="#94a3b8"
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
                  cursor={{ fill: 'rgba(148, 163, 184, 0.08)' }}
                  contentStyle={{
                    backgroundColor: '#0f172a',
                    borderColor: '#334155',
                    borderRadius: '0.75rem',
                    fontSize: '12px',
                    color: '#f8fafc',
                  }}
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
                  fill={chartMetric === 'salesIdr' ? '#10b981' : '#6366f1'}
                  radius={[8, 8, 0, 0]}
                  maxBarSize={56}
                />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
        <p className="mt-2 text-[11px] text-slate-500">
          Hours shown in event time ({EVENT_TIME_ZONE_LABEL}). Voided orders are excluded.
        </p>
      </div>

      {/* Top-Selling Items (transaction_items of completed sales) */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/85 p-6 shadow-xl">
        <div className="flex items-center gap-2">
          <Crown className="h-5 w-5 text-amber-400" />
          <div>
            <h3 className="text-base font-bold text-white">Top-Selling Items</h3>
            <p className="text-xs text-slate-400">
              From itemized receipts of completed sales (voided orders excluded).
            </p>
          </div>
        </div>

        {analytics.topItems.length === 0 ? (
          <p className="mt-4 rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-500">
            No items sold yet.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400">
                  <th className="py-2 pr-3">#</th>
                  <th className="py-2 pr-3">Item</th>
                  <th className="py-2 pr-3 text-right">Qty Sold</th>
                  <th className="py-2 pr-3 text-right">Orders</th>
                  <th className="py-2 pr-3 text-right">Revenue</th>
                  <th className="py-2 text-right">Share</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {analytics.topItems.map((item, index) => (
                  <tr key={item.key}>
                    <td className="py-2 pr-3 font-mono text-slate-500">{index + 1}</td>
                    <td className="py-2 pr-3">
                      <span className="font-semibold text-white">{item.name}</span>
                      {item.isCustom && (
                        <span className="ml-1.5 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                          keypad
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono font-bold text-white">
                      {item.quantity}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono text-slate-300">{item.orders}</td>
                    <td className="py-2 pr-3 text-right font-mono font-bold text-emerald-300">
                      {formatIdr(item.revenueIdr)}
                    </td>
                    <td className="py-2 text-right">
                      <div className="ml-auto flex w-24 items-center justify-end gap-2">
                        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-800">
                          <div
                            className="h-full rounded-full bg-emerald-500"
                            style={{ width: `${item.revenueSharePct}%` }}
                          />
                        </div>
                        <span className="w-8 font-mono text-slate-400">{item.revenueSharePct}%</span>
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