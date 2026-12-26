import React, { useEffect, useRef } from 'react';
import { CalendarDays, HardDrive, Radar, ShieldAlert, ShieldCheck, Ticket, type LucideIcon } from 'lucide-react';

export type AdminTab = 'radar' | 'ledger' | 'tickets' | 'ticketing' | 'lifecycle' | 'storage';

export const ADMIN_TABS: ReadonlyArray<{ id: AdminTab; label: string; icon: LucideIcon }> = [
  { id: 'radar', label: 'Floor Traffic Radar', icon: Radar },
  { id: 'ledger', label: 'Ledger & Alerts', icon: ShieldAlert },
  { id: 'tickets', label: 'Event Ticket Codes', icon: Ticket },
  { id: 'ticketing', label: 'Ticketing API', icon: ShieldCheck },
  { id: 'lifecycle', label: 'Events', icon: CalendarDays },
  { id: 'storage', label: 'Storage', icon: HardDrive },
];

interface AdminTabsProps {
  activeTab: AdminTab;
  onSelect: (tab: AdminTab) => void;
  /** Flagged sales waiting for review, shown on Ledger & Alerts. */
  alertCount: number;
}

/** The console's tabs: always one row, which scrolls sideways where it is too narrow. */
export const AdminTabs: React.FC<AdminTabsProps> = ({ activeTab, onSelect, alertCount }) => {
  const row = useRef<HTMLElement>(null);

  // Other buttons switch tabs too: keep the active one in sight. Only the row
  // scrolls, never the page.
  useEffect(() => {
    const active = row.current?.querySelector<HTMLElement>('[aria-current]');
    if (!row.current || !active) return;
    const { offsetLeft: left, offsetWidth: width } = active;
    const { scrollLeft, clientWidth } = row.current;
    if (left < scrollLeft || left + width > scrollLeft + clientWidth) {
      row.current.scrollLeft = left - (clientWidth - width) / 2;
    }
  }, [activeTab]);

  return (
    <nav
      ref={row}
      aria-label="Organizer console"
      className="no-scrollbar relative -mx-4 mt-5 flex flex-nowrap gap-1.5 overflow-x-auto border-t border-line px-4 pb-1 pt-4 sm:-mx-6 sm:px-6 xl:gap-2"
    >
      {ADMIN_TABS.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          aria-current={activeTab === id ? 'page' : undefined}
          onClick={() => onSelect(id)}
          className={`inline-flex min-h-[40px] shrink-0 items-center gap-2 whitespace-nowrap rounded-xl border px-3.5 py-2 text-xs font-bold transition xl:px-4 xl:text-[13px] ${
            activeTab === id
              ? 'border-warning-500 bg-warning-500 text-on-gold'
              : 'border-line bg-recess/60 text-ink-soft hover:bg-raised'
          }`}
        >
          <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
          {label}
          {id === 'ledger' && alertCount > 0 && (
            <span className="rounded-full bg-danger-600 px-1.5 py-0.5 text-[10px] font-extrabold tabular-nums text-on-brand">
              {alertCount > 99 ? '99+' : alertCount}
              <span className="sr-only"> to review</span>
            </span>
          )}
        </button>
      ))}
    </nav>
  );
};
