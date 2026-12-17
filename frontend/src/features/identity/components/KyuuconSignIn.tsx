import React from 'react';
import { BadgeCheck, ChevronRight, MailWarning } from 'lucide-react';
import { ModalShell } from '../../../components/ModalShell';
import { DEMO_KYUUCON_ACCOUNTS, KYUUCON_BRAND, type DemoKyuuconAccount } from '../kyuuconSso';

export const KyuuconMark: React.FC<{ className?: string }> = ({ className = 'h-5 w-5 text-[11px]' }) => (
  <span
    aria-hidden="true"
    className={`inline-flex shrink-0 items-center justify-center rounded-md font-black leading-none ${className}`}
    style={{ backgroundColor: KYUUCON_BRAND.mark, color: KYUUCON_BRAND.markText }}
  >
    K
  </span>
);

export const KyuuconButton: React.FC<{
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
}> = ({ onClick, disabled, busy }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled || busy}
    data-testid="kyuucon-sso-button"
    className="kyuucon-btn tm-disabled flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-xs font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
    style={
      {
        backgroundColor: KYUUCON_BRAND.surface,
        borderColor: KYUUCON_BRAND.border,
        color: KYUUCON_BRAND.text,
        outlineColor: KYUUCON_BRAND.border,
      } as React.CSSProperties
    }
  >
    <KyuuconMark />
    <span>{busy ? 'Opening KYUUCON...' : 'Continue with KYUUCON'}</span>
  </button>
);

/**
 * Demo Mode stand-in for KYUUCON's sign-in screen: pick an existing KYUUCON
 * account (signs straight in) or a new one (1-step display name screen).
 */
export const DemoKyuuconModal: React.FC<{
  isOpen: boolean;
  onClose: () => void;
  onChoose: (account: DemoKyuuconAccount) => void;
  busy?: boolean;
}> = ({ isOpen, onClose, onChoose, busy }) => (
  <ModalShell
    isOpen={isOpen}
    onClose={onClose}
    title="Sign in with KYUUCON"
    subtitle="Demo Mode: a simulated KYUUCON account picker. Nothing leaves this device."
    icon={<KyuuconMark className="h-6 w-6 text-xs" />}
  >
    <ul className="space-y-2" aria-label="Simulated KYUUCON accounts">
      {DEMO_KYUUCON_ACCOUNTS.map((account) => (
        <li key={account.sub}>
          <button
            type="button"
            disabled={busy}
            onClick={() => onChoose(account)}
            className="tm-disabled flex min-h-[56px] w-full items-center gap-3 rounded-xl border border-line bg-raised px-3.5 py-2.5 text-left transition hover:border-line-strong"
          >
            <KyuuconMark className="h-8 w-8 text-sm" />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-1.5 text-sm font-semibold text-ink">
                {account.name}
                {account.email_verified ? (
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-bold text-accent-strong">
                    <BadgeCheck className="h-3 w-3" aria-hidden="true" />
                    Verified
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-0.5 rounded-full border border-line-strong px-1.5 py-0.5 text-[10px] font-bold text-ink-muted">
                    <MailWarning className="h-3 w-3" aria-hidden="true" />
                    Unverified email
                  </span>
                )}
              </span>
              <span className="block truncate text-xs text-ink-muted">{account.email}</span>
              <span className="block text-[11px] text-ink-dim">{account.hint}</span>
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  </ModalShell>
);
