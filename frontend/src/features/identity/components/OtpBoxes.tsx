import React, { useImperativeHandle, useRef } from 'react';
import { backspaceOtp, pasteOtp, typeOtp, type OtpDigits, type OtpEdit } from '../emailVerification';

export interface OtpBoxesHandle {
  focusFirst: () => void;
}

interface OtpBoxesProps {
  digits: OtpDigits;
  onDigits: (digits: OtpDigits) => void;
  readOnly?: boolean;
  invalid?: boolean;
}

/** The six boxes of an emailed code. Pasting the code into any box fills them all. */
export const OtpBoxes = React.forwardRef<OtpBoxesHandle, OtpBoxesProps>(
  ({ digits, onDigits, readOnly = false, invalid = false }, ref) => {
    const boxes = useRef<Array<HTMLInputElement | null>>([]);
    useImperativeHandle(ref, () => ({ focusFirst: () => boxes.current[0]?.focus() }), []);

    const apply = (edit: OtpEdit) => {
      boxes.current[edit.focus]?.focus();
      onDigits(edit.digits);
    };

    return (
      <div role="group" aria-label="6-digit code" className="grid grid-cols-6 gap-1.5 sm:gap-2.5">
        {digits.map((digit, i) => (
          <input
            key={i}
            ref={(el) => {
              boxes.current[i] = el;
            }}
            type="text"
            inputMode="numeric"
            autoComplete={i === 0 ? 'one-time-code' : 'off'}
            autoFocus={i === 0}
            value={digit}
            readOnly={readOnly}
            aria-label={`Digit ${i + 1}`}
            aria-invalid={invalid || undefined}
            onFocus={(e) => e.target.select()}
            onChange={(e) => apply(typeOtp(digits, i, e.target.value))}
            onPaste={(e) => {
              e.preventDefault();
              if (!readOnly) apply(pasteOtp(digits, i, e.clipboardData.getData('text')));
            }}
            onKeyDown={(e) => {
              if (e.key === 'Backspace' && !digit) {
                e.preventDefault();
                if (!readOnly) apply(backspaceOtp(digits, i));
              } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                boxes.current[i + (e.key === 'ArrowLeft' ? -1 : 1)]?.focus();
              }
            }}
            className="tm-input min-h-[52px] w-full min-w-0 px-0 text-center font-mono text-xl font-semibold tabular-nums"
          />
        ))}
      </div>
    );
  }
);
OtpBoxes.displayName = 'OtpBoxes';
