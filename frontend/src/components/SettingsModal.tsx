import React, { useEffect, useId, useState } from 'react';
import {
  Check,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  Palette,
  Settings,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { ModalShell } from './ModalShell';
import { ProfileAvatarSetting } from './ProfileAvatarEditor';
import { useApp } from '../context/AppContext';
import {
  DISPLAY_NAME_MAX_LENGTH,
  NEW_PASSWORD_MAX_LENGTH,
  normalizeDisplayName,
  userHasPassword,
  validatePasswordChange,
} from '../lib/accountSettings';
import { usePosPreference } from '../lib/posPreferences';
import { hasBoothAccess } from '../lib/roles';
import { THEMES, skyGradientCss } from '../lib/theme';
import { useTheme } from '../lib/useTheme';
import { DEMO_PASSWORD_CHANGE_MESSAGE } from '../services/apiClient';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface SegOption<T extends string> {
  value: T;
  label: string;
  icon?: React.ReactNode;
}

function SegmentedSetting<T extends string>({
  label,
  hint,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  hint: string;
  value: T;
  options: SegOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2.5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="min-w-0">
        <p className="text-sm font-semibold text-ink">{label}</p>
        <p className="mt-0.5 text-xs text-ink-dim">{hint}</p>
      </div>
      <div
        className={`tm-seg shrink-0 self-start sm:self-auto ${disabled ? 'opacity-60' : ''}`}
        role="radiogroup"
        aria-label={label}
      >
        {options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={value === opt.value}
            disabled={disabled}
            onClick={() => onChange(opt.value)}
            className={`tm-seg-btn min-h-[32px] min-w-[76px] disabled:cursor-not-allowed ${
              value === opt.value ? 'tm-seg-btn-active' : ''
            }`}
          >
            {opt.icon}
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function SectionLabel({ children, note }: { children: React.ReactNode; note?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-dim">{children}</p>
      {note && <p className="text-[11px] text-ink-dim">{note}</p>}
    </div>
  );
}

function StatusLine({ error, success }: { error: string | null; success: string | null }) {
  if (error) {
    return (
      <p role="alert" className="mt-2 text-xs text-danger">
        {error}
      </p>
    );
  }
  if (success) {
    return (
      <p role="status" className="mt-2 flex items-center gap-1 text-xs text-ink-muted">
        <Check className="h-3.5 w-3.5 text-brand-highlight" />
        {success}
      </p>
    );
  }
  return null;
}

function PasswordField({
  label,
  value,
  onChange,
  autoComplete,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: 'current-password' | 'new-password';
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-ink-muted">
        {label}
      </label>
      <input
        id={id}
        type="password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        maxLength={NEW_PASSWORD_MAX_LENGTH}
        className="tm-input min-h-[38px] px-3 text-sm"
      />
    </div>
  );
}

const errorMessage = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? err.message : fallback;

/** Sky Hours theme picker: 2x2 grid, applies instantly and persists per device. */
function AppearanceSetting() {
  const [theme, setTheme] = useTheme();

  return (
    <div className="py-3.5">
      <div className="flex items-center gap-2">
        <Palette className="h-4 w-4 text-ink-dim" aria-hidden="true" />
        <p className="text-sm font-semibold text-ink">Sky Theme</p>
      </div>
      <p className="mt-0.5 text-xs text-ink-dim">
        Pick the sky behind every screen. Cards and prices stay on solid surfaces.
      </p>
      <div className="mt-3 grid grid-cols-2 gap-3" role="radiogroup" aria-label="Sky theme">
        {THEMES.map((t) => {
          const active = theme === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setTheme(t.id)}
              className={`group relative flex min-w-0 items-stretch gap-2.5 rounded-xl border bg-raised p-2 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
                active
                  ? 'border-brand ring-2 ring-brand/40'
                  : 'border-line hover:border-line-strong'
              }`}
            >
              <span
                className="h-[52px] w-9 shrink-0 rounded-lg border border-black/10 shadow-inner"
                style={{ backgroundImage: skyGradientCss(t.id) }}
                aria-hidden="true"
              />
              <span className="flex min-w-0 flex-1 flex-col justify-center">
                <span className="truncate text-xs font-semibold text-ink">{t.label}</span>
                <span className="mt-0.5 flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[11px] tabular-nums text-ink-muted">{t.skyTime}</span>
                  {t.isDefault && (
                    <span className="rounded border border-line px-1 text-[10px] font-medium leading-4 text-ink-dim">
                      Default
                    </span>
                  )}
                </span>
              </span>
              {active && (
                <span
                  className="absolute right-1.5 top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-brand text-on-brand"
                  aria-hidden="true"
                >
                  <Check className="h-3 w-3" strokeWidth={3} />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Display name, synced with the account (navbar / profile update on save). */
function DisplayNameSetting() {
  const { currentUser, updateProfile } = useApp();
  const inputId = useId();
  const savedName = currentUser?.username ?? '';
  const [draft, setDraft] = useState(savedName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  useEffect(() => {
    setDraft(savedName);
  }, [savedName]);

  const cleaned = draft.replace(/\s+/g, ' ').trim();
  const unchanged = cleaned === savedName;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    let name: string;
    try {
      name = normalizeDisplayName(draft);
    } catch (err) {
      setError(errorMessage(err, 'Invalid display name.'));
      return;
    }
    if (name === savedName) return;
    setSaving(true);
    try {
      const user = await updateProfile({ username: name });
      setDraft(user.username);
      setSuccess('Display name updated.');
    } catch (err) {
      setError(errorMessage(err, 'Could not update your display name.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="py-3.5">
      <label htmlFor={inputId} className="text-sm font-semibold text-ink">
        Display Name
      </label>
      <p className="mt-0.5 text-xs text-ink-dim">
        Your handle in the navbar, on your profile and on leaderboards. 2-{DISPLAY_NAME_MAX_LENGTH}{' '}
        characters, must be unique.
      </p>
      <div className="mt-2.5 flex gap-2">
        <input
          id={inputId}
          type="text"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
            setSuccess(null);
          }}
          maxLength={DISPLAY_NAME_MAX_LENGTH + 8}
          autoComplete="nickname"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          className="tm-input min-h-[38px] min-w-0 flex-1 px-3 text-sm"
        />
        <button
          type="submit"
          disabled={saving || unchanged || cleaned.length === 0}
          className="tm-btn-primary min-h-[38px] min-w-[72px] shrink-0 px-4 text-sm"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-label="Saving" /> : 'Save'}
        </button>
      </div>
      <StatusLine error={error} success={success} />
    </form>
  );
}

/** Leaderboard privacy toggle, saved to the account as soon as it changes. */
function LeaderboardPrivacySetting() {
  const { currentUser, updateProfile } = useApp();
  const isAnonymous = Boolean(currentUser?.anonymous_leaderboard);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleChange = async (value: 'visible' | 'anonymous') => {
    const next = value === 'anonymous';
    if (next === isAnonymous || saving) return;
    setSaving(true);
    setError(null);
    try {
      await updateProfile({ anonymous_leaderboard: next });
    } catch (err) {
      setError(errorMessage(err, 'Could not update leaderboard privacy.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <SegmentedSetting
        label="Leaderboard Privacy"
        hint="Show my handle as Anonymous on public leaderboards & TV displays. Your rank and score still count."
        value={isAnonymous ? 'anonymous' : 'visible'}
        onChange={(v) => void handleChange(v)}
        disabled={saving}
        options={[
          { value: 'visible', label: 'Visible', icon: <Eye className="h-3.5 w-3.5" /> },
          { value: 'anonymous', label: 'Anonymous', icon: <EyeOff className="h-3.5 w-3.5" /> },
        ]}
      />
      {error && <StatusLine error={error} success={null} />}
    </div>
  );
}

/** Change Password. Hidden for Google-only accounts, explained in Demo Mode. */
function ChangePasswordSetting({ isDemoMode }: { isDemoMode: boolean }) {
  const { changePassword } = useApp();
  const [expanded, setExpanded] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  if (isDemoMode) {
    return (
      <div className="flex items-start gap-3 py-3.5">
        <Lock className="mt-0.5 h-4 w-4 shrink-0 text-ink-dim" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-ink">Change Password</p>
          <p className="mt-0.5 text-xs text-ink-dim">{DEMO_PASSWORD_CHANGE_MESSAGE}</p>
        </div>
      </div>
    );
  }

  const reset = () => {
    setCurrent('');
    setNext('');
    setConfirm('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSuccess(null);
    const problem = validatePasswordChange(current, next, confirm);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await changePassword(current, next);
      reset();
      setExpanded(false);
      setSuccess('Password updated. Use it next time you sign in.');
    } catch (err) {
      setError(errorMessage(err, 'Could not change your password.'));
    } finally {
      setSaving(false);
    }
  };

  if (!expanded) {
    return (
      <div className="py-3.5">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-ink">Change Password</p>
            <p className="mt-0.5 text-xs text-ink-dim">
              You'll need your current password. Other signed-in devices stay signed in.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setExpanded(true);
              setSuccess(null);
            }}
            className="tm-btn-secondary min-h-[34px] shrink-0 self-start px-3 text-xs sm:self-auto"
          >
            <KeyRound className="h-3.5 w-3.5" />
            Change
          </button>
        </div>
        <StatusLine error={null} success={success} />
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3 py-3.5">
      <p className="text-sm font-semibold text-ink">Change Password</p>
      <PasswordField
        label="Current password"
        value={current}
        onChange={setCurrent}
        autoComplete="current-password"
      />
      <PasswordField
        label="New password (8+ characters)"
        value={next}
        onChange={setNext}
        autoComplete="new-password"
      />
      <PasswordField
        label="Confirm new password"
        value={confirm}
        onChange={setConfirm}
        autoComplete="new-password"
      />
      <StatusLine error={error} success={null} />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={() => {
            reset();
            setError(null);
            setExpanded(false);
          }}
          className="tm-btn-ghost min-h-[36px] px-3 text-sm"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={saving || !current || !next || !confirm}
          className="tm-btn-primary min-h-[36px] min-w-[132px] px-4 text-sm"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-label="Saving" /> : 'Update Password'}
        </button>
      </div>
    </form>
  );
}

/**
 * Account & Privacy settings are saved to the user's account (Synced mode) or
 * this browser's Demo Mode store; Tenant POS preferences are localStorage only.
 */
export const SettingsModal: React.FC<SettingsModalProps> = ({ isOpen, onClose }) => {
  const { currentUser, isDemoMode, userTenants } = useApp();

  const showPassword = currentUser !== null && userHasPassword(currentUser);
  // Signed-out viewers keep the device preferences; attendee-only accounts
  // have no POS, so the section would be noise for them.
  const showBoothPos = !currentUser || hasBoothAccess(currentUser, userTenants.length > 0);

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      title="Settings"
      subtitle={
        isDemoMode
          ? 'Demo Mode: account changes stay in this browser.'
          : 'Account settings sync to your RallyPOS account.'
      }
      icon={<Settings className="h-4 w-4" />}
      widthClass="max-w-lg"
      footer={
        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="tm-btn-primary min-h-[38px] px-4 text-sm">
            Done
          </button>
        </div>
      }
    >
      <SectionLabel note="This device only">Appearance</SectionLabel>
      <AppearanceSetting />
      <div className="my-3 border-t border-line" />

      {currentUser && (
        <>
          <SectionLabel note={isDemoMode ? 'Demo Mode' : 'Synced'}>Account</SectionLabel>
          {/* Keyed by user so drafts never leak between accounts. */}
          <div className="divide-y divide-line" key={currentUser.id}>
            <ProfileAvatarSetting />
            <DisplayNameSetting />
            <LeaderboardPrivacySetting />
            {showPassword && <ChangePasswordSetting isDemoMode={isDemoMode} />}
          </div>
        </>
      )}

      {showBoothPos && (
        <>
          {currentUser && <div className="my-3 border-t border-line" />}
          <BoothPosSettings />
        </>
      )}
    </ModalShell>
  );
};

/** Per-device POS preferences (localStorage only), for users with booth access. */
function BoothPosSettings() {
  const [soundMuted, setSoundMuted] = usePosPreference('soundMuted');
  const [paymentMethod, setPaymentMethod] = usePosPreference('defaultPaymentMethod');
  const [density, setDensity] = usePosPreference('catalogDensity');

  return (
    <>
      <SectionLabel note="This device only">Tenant POS</SectionLabel>
      <div className="divide-y divide-line">
        <SegmentedSetting
          label="POS Sound Effects"
          hint="Taps, charge chimes and bounty fanfares. Same switch as the speaker in the Event Hub bar."
          value={soundMuted ? 'off' : 'on'}
          onChange={(v) => setSoundMuted(v === 'off')}
          options={[
            { value: 'on', label: 'On', icon: <Volume2 className="h-3.5 w-3.5" /> },
            { value: 'off', label: 'Off', icon: <VolumeX className="h-3.5 w-3.5" /> },
          ]}
        />
        <SegmentedSetting
          label="Default Payment Method"
          hint="Selected when the POS terminal opens. You can still switch per charge."
          value={paymentMethod}
          onChange={setPaymentMethod}
          options={[
            { value: 'qris', label: 'QRIS' },
            { value: 'cash', label: 'Cash' },
          ]}
        />
        <SegmentedSetting
          label="Catalog Density"
          hint="Compact uses shorter tiles and an extra column on wide screens for big menus."
          value={density}
          onChange={setDensity}
          options={[
            { value: 'comfortable', label: 'Comfortable' },
            { value: 'compact', label: 'Compact' },
          ]}
        />
      </div>
    </>
  );
}
