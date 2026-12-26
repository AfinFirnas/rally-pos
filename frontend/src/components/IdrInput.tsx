import React, { useLayoutEffect, useRef } from 'react';

const MAX_IDR = 999_999_999;
const groupFormatter = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 });

/** "350000" -> "350.000" (id-ID thousands separators). */
export function groupIdrDigits(value: number): string {
  return groupFormatter.format(value);
}

/** Digits typed into a grouped field -> integer, or null when empty. */
export function parseGroupedIdr(text: string): number | null {
  const digits = text.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  if (!digits) return null;
  const n = Number.parseInt(digits, 10);
  return Number.isSafeInteger(n) ? Math.min(n, MAX_IDR) : MAX_IDR;
}

interface IdrInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> {
  value: number | null;
  onValueChange: (value: number | null) => void;
  /** Wrapper classes (the "Rp" prefix is rendered inside it). */
  className?: string;
  inputClassName?: string;
}

/**
 * Rupiah amount field with live thousand separators ("Rp 350.000") that keeps
 * the caret where the cashier is typing and can be cleared completely.
 */
export const IdrInput: React.FC<IdrInputProps> = ({
  value,
  onValueChange,
  className = '',
  inputClassName = '',
  ...inputProps
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  // Digits to the right of the caret, restored after the value is re-grouped.
  const digitsAfterCaret = useRef<number | null>(null);
  const display = value === null ? '' : groupIdrDigits(value);

  useLayoutEffect(() => {
    const el = inputRef.current;
    const keepRight = digitsAfterCaret.current;
    if (!el || keepRight === null || document.activeElement !== el) return;
    digitsAfterCaret.current = null;
    let pos = el.value.length;
    let seen = 0;
    while (pos > 0 && seen < keepRight) {
      pos -= 1;
      if (/\d/.test(el.value[pos])) seen += 1;
    }
    el.setSelectionRange(pos, pos);
  }, [display]);

  return (
    <div
      className={`flex items-center rounded-lg border border-line bg-recess transition focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/30 ${className}`}
    >
      <span className="select-none pl-2.5 text-xs text-ink-dim">Rp</span>
      <input
        {...inputProps}
        ref={inputRef}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        value={display}
        onChange={(e) => {
          const text = e.target.value;
          const caret = e.target.selectionStart ?? text.length;
          digitsAfterCaret.current = text.slice(caret).replace(/\D/g, '').length;
          onValueChange(parseGroupedIdr(text));
        }}
        className={`min-w-0 flex-1 self-stretch bg-transparent px-1.5 py-2 text-xs tabular-nums text-ink placeholder-ink-dim focus:outline-none ${inputClassName}`}
      />
    </div>
  );
};
