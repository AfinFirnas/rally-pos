import React, { useMemo } from 'react';
import { Sparkles } from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import { listDemoTickets, shouldShowDemoTickets } from '../../../lib/demoTickets';
import type { UserTypeCode } from '../../../types/types';

interface DemoTicketPillsProps {
  /** The event the code will be claimed for. Nothing renders without one. */
  eventId: string | null | undefined;
  onPick: (code: string) => void;
  /** Limit to one ticket role (e.g. 'merchant' on booth-unlock forms). */
  role?: UserTypeCode;
  className?: string;
}

const ROLE_LABEL: Partial<Record<UserTypeCode, string>> = {
  buyer: 'Visitor',
  merchant: 'Tenant',
  staff: 'Staff',
};

/**
 * Quick-fill buttons for this event's TKT-DEMO-* codes. Rendered only in Demo
 * Mode or while a demo code can still be claimed; claimed codes are shown
 * disabled so a pill never leads to an immediate error.
 */
export const DemoTicketPills: React.FC<DemoTicketPillsProps> = ({
  eventId,
  onPick,
  role,
  className = '',
}) => {
  const { dataset, currentUser, isDemoMode } = useApp();
  const options = useMemo(
    () => listDemoTickets(dataset.ticket_uids, eventId, currentUser?.id, role),
    [dataset.ticket_uids, eventId, currentUser?.id, role]
  );

  if (!shouldShowDemoTickets(options, isDemoMode)) return null;

  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`}>
      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-ink-muted">
        <Sparkles className="h-3 w-3 text-warning-400" />
        Demo codes:
      </span>
      {options.map((option) => {
        const available = option.status === 'available';
        const tone =
          option.role === 'merchant'
            ? 'border-success-500/35 bg-success-500/10 text-success-300 hover:bg-success-500/20'
            : 'border-accent-500/35 bg-accent-500/10 text-brand-highlight hover:bg-accent-500/20';
        return (
          <button
            key={option.code}
            type="button"
            disabled={!available}
            onClick={() => onPick(option.code)}
            title={
              available
                ? `Fill ${option.code}`
                : option.status === 'yours'
                  ? 'You already used this demo code'
                  : 'This demo code has already been claimed'
            }
            className={`min-h-[34px] rounded-lg border px-3 py-1 font-mono text-[11px] font-semibold transition disabled:cursor-not-allowed disabled:border-line disabled:bg-surface disabled:text-ink-dim ${tone}`}
          >
            {ROLE_LABEL[option.role] ?? option.role}: {option.code}
            {!available && (
              <span className="ml-1 font-sans">
                ({option.status === 'yours' ? 'used' : 'claimed'})
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};
