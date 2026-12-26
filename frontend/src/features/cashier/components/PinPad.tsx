import React, { useEffect, useRef } from 'react';
import { Delete } from 'lucide-react';
import { CASHIER_PIN_LENGTH } from '../cashierLock';

interface PinPadProps {
  value: string;
  onChange: (pin: string) => void;
  /** Names the field for screen readers. */
  label: string;
  /** Show the digits instead of dots. */
  visible?: boolean;
  invalid?: boolean;
  disabled?: boolean;
}

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;
const keyClass =
  'tm-disabled flex h-12 items-center justify-center rounded-xl border border-line bg-raised text-lg font-semibold tabular-nums text-ink transition hover:border-line-strong active:bg-recess';

/** Four boxes and a keypad. A keyboard works too; phones keep theirs closed. */
export const PinPad: React.FC<PinPadProps> = ({
  value,
  onChange,
  label,
  visible = false,
  invalid = false,
  disabled = false,
}) => {
  const field = useRef<HTMLInputElement>(null);
  // Also after a wrong PIN, when the pad was disabled for a moment.
  useEffect(() => {
    if (!disabled) field.current?.focus();
  }, [disabled]);

  const press = (digit: string) => {
    if (value.length < CASHIER_PIN_LENGTH) onChange(value + digit);
  };

  return (
    <div className="mx-auto w-full max-w-[17rem]">
      <div className="relative">
        <div className="grid grid-cols-4 gap-2.5" aria-hidden="true">
          {Array.from({ length: CASHIER_PIN_LENGTH }, (_, i) => (
            <span
              key={i}
              className={`flex h-14 items-center justify-center rounded-xl border bg-recess font-mono text-2xl font-semibold text-ink ${
                invalid
                  ? 'border-danger/60'
                  : i === value.length && !disabled
                    ? 'border-brand'
                    : 'border-line-strong'
              }`}
            >
              {value[i] === undefined ? '' : visible ? value[i] : '•'}
            </span>
          ))}
        </div>
        {/* The real field lies over the boxes. Not type="password": browsers would offer to save the PIN. */}
        <input
          ref={field}
          type="text"
          inputMode="none"
          autoComplete="off"
          name="cashier-pin"
          aria-label={label}
          aria-invalid={invalid || undefined}
          value={value}
          disabled={disabled}
          maxLength={CASHIER_PIN_LENGTH}
          onChange={(e) => onChange(e.target.value.replace(/[^0-9]/g, '').slice(0, CASHIER_PIN_LENGTH))}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        />
      </div>

      {/* A tap leaves the focus in the field, so the keyboard keeps working after it. */}
      <div
        className="mt-4 grid grid-cols-3 gap-2"
        role="group"
        aria-label="Number pad"
        onMouseDown={(e) => e.preventDefault()}
      >
        {KEYS.map((digit) => (
          <button key={digit} type="button" disabled={disabled} onClick={() => press(digit)} className={keyClass}>
            {digit}
          </button>
        ))}
        <span />
        <button type="button" disabled={disabled} onClick={() => press('0')} className={keyClass}>
          0
        </button>
        <button
          type="button"
          disabled={disabled || value === ''}
          onClick={() => onChange(value.slice(0, -1))}
          aria-label="Delete last digit"
          className={keyClass}
        >
          <Delete className="h-5 w-5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
