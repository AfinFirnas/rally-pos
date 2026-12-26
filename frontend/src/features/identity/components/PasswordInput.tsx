import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

interface PasswordInputProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: 'current-password' | 'new-password';
  placeholder?: string;
  /** For tests: start with the password readable. */
  initiallyVisible?: boolean;
}

/** A labelled password field with a Show / Hide button. */
export const PasswordInput: React.FC<PasswordInputProps> = ({
  id,
  label,
  value,
  onChange,
  autoComplete,
  placeholder,
  initiallyVisible = false,
}) => {
  const [visible, setVisible] = useState(initiallyVisible);
  const Icon = visible ? EyeOff : Eye;
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-xs font-semibold text-ink-muted">
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoComplete={autoComplete}
          // Readable text must not be "corrected" or capitalised by a phone.
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="tm-input min-h-[44px] w-full px-3.5 py-2.5 pr-12 text-sm"
        />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? 'Hide password' : 'Show password'}
          aria-controls={id}
          className="absolute right-0.5 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-lg text-ink-dim hover:text-ink"
        >
          <Icon className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
