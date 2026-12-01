import React from 'react';
import { Settings, Volume2, VolumeX } from 'lucide-react';
import { ModalShell } from './ModalShell';
import { usePosPreference } from '../lib/posPreferences';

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
}: {
  label: string;
  hint: string;
  value: T;
  options: SegOption<T>[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="min-w-0">
        <p className="text-sm font-semibold text-ink">{label}</p>
        <p className="mt-0.5 text-xs text-ink-dim">{hint}</p>
      </div>
      <div className="tm-seg shrink-0 self-start sm:self-auto" role="radiogroup" aria-label={label}>
        {options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={value === opt.value}
            onClick={() => onChange(opt.value)}
            className={`tm-seg-btn min-h-[32px] min-w-[76px] ${value === opt.value ? 'tm-seg-btn-active' : ''}`}
          >
            {opt.icon}
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Per-device POS preferences. Everything here is localStorage only. */
export const SettingsModal: React.FC<SettingsModalProps> = ({ isOpen, onClose }) => {
  const [soundMuted, setSoundMuted] = usePosPreference('soundMuted');
  const [paymentMethod, setPaymentMethod] = usePosPreference('defaultPaymentMethod');
  const [density, setDensity] = usePosPreference('catalogDensity');

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      title="Settings"
      subtitle="Saved on this device only."
      icon={<Settings className="h-4 w-4" />}
      footer={
        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="tm-btn-primary min-h-[38px] px-4 text-sm">
            Done
          </button>
        </div>
      }
    >
      <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-dim">Booth POS</p>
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
    </ModalShell>
  );
};
