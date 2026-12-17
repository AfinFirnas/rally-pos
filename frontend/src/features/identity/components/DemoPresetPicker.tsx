import React from 'react';
import { ArrowRight, QrCode, Shield, ShoppingBag, Store } from 'lucide-react';
import type { DemoPresetRole } from '../../../context/AppContext';

/** The four Interactive Demo Preview roles (shared by /auth and the landing page). */
export const DEMO_PRESETS = [
  { id: 'fresh_buyer', label: 'New Visitor (Code)', icon: QrCode },
  { id: 'active_buyer', label: 'Rizky (#1 Patron)', icon: ShoppingBag },
  { id: 'merchant', label: 'KitsuneInk (Tenant)', icon: Store },
  { id: 'admin', label: 'Event Organizer', icon: Shield },
] as const satisfies readonly { id: DemoPresetRole; label: string; icon: unknown }[];

export const DemoTicketHint: React.FC = () => (
  <>
    Explore Comifuro Demo with sample booths, visitors, and Event Ticket Codes{' '}
    <code className="whitespace-nowrap rounded border border-line bg-raised px-1.5 py-0.5 text-ink">TKT-DEMO-BYR</code>{' '}
    &amp;{' '}
    <code className="whitespace-nowrap rounded border border-line bg-raised px-1.5 py-0.5 text-ink">TKT-DEMO-SLR</code>.
  </>
);

interface DemoPresetPickerProps {
  value: DemoPresetRole;
  onChange: (preset: DemoPresetRole) => void;
  onLaunch: () => void;
  busy?: boolean;
}

/**
 * Role grid + "Launch Demo Preview". Labels wrap instead of truncating, and
 * below 380px (e.g. 360px Samsung) the grid stacks to one column.
 */
export const DemoPresetPicker: React.FC<DemoPresetPickerProps> = ({ value, onChange, onLaunch, busy = false }) => (
  <>
    <div className="mt-3 grid grid-cols-1 gap-2 min-[380px]:grid-cols-2" role="radiogroup" aria-label="Demo role">
      {DEMO_PRESETS.map((item) => {
        const Icon = item.icon;
        const selected = value === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(item.id)}
            className={`flex min-h-[44px] items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium leading-tight transition ${
              selected
                ? 'border-line-strong bg-raised text-ink'
                : 'border-line bg-recess text-ink-muted hover:border-line-strong hover:text-ink'
            }`}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{item.label}</span>
          </button>
        );
      })}
    </div>

    <button
      type="button"
      disabled={busy}
      onClick={onLaunch}
      className="tm-disabled tm-btn-ghost mt-3 min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm"
    >
      <span>{busy ? 'Launching…' : 'Launch Demo Preview'}</span>
      <ArrowRight className="h-4 w-4" aria-hidden="true" />
    </button>
  </>
);
