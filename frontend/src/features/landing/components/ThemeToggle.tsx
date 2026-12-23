import React from 'react';
import { Moon, Sun } from 'lucide-react';
import { useDarkLightTheme } from '../../../lib/useTheme';

/**
 * Public navbar Dark/Light pill switch. The full Sky Hours picker lives in
 * Settings; the thumb sits behind the current mode (Sun left, Moon right).
 */
export const ThemeToggle: React.FC = () => {
  const { isDark, toggleDarkLight } = useDarkLightTheme();
  const label = isDark ? 'Switch to light theme' : 'Switch to dark theme';

  return (
    <button
      type="button"
      role="switch"
      onClick={toggleDarkLight}
      aria-label={label}
      title={label}
      aria-checked={isDark}
      // h-8 matches the Login pill and menu button beside it.
      className="relative inline-grid h-8 shrink-0 cursor-pointer grid-cols-[1.75rem_1.75rem] items-center rounded-full border border-line bg-recess/90 p-0.5 transition-colors hover:border-line-strong"
    >
      <span
        className={`absolute inset-y-0.5 left-0.5 w-7 rounded-full border border-line-strong bg-raised shadow-sm transition-transform duration-200 motion-reduce:transition-none ${
          isDark ? 'translate-x-full' : ''
        }`}
        aria-hidden="true"
      />
      <Sun className={`relative h-3.5 w-3.5 justify-self-center ${isDark ? 'text-ink-dim' : 'text-ink'}`} aria-hidden="true" />
      <Moon className={`relative h-3.5 w-3.5 justify-self-center ${isDark ? 'text-ink' : 'text-ink-dim'}`} aria-hidden="true" />
    </button>
  );
};
