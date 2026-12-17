import React, { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, Palette } from 'lucide-react';
import { THEMES, getThemeMeta, skyGradientCss } from '../../../lib/theme';
import { useTheme } from '../../../lib/useTheme';

interface ThemePickerProps {
  /** Mobile navbar: icon-only trigger. */
  compact?: boolean;
}

/**
 * Sky Hours theme dropdown. Uses the app-wide useTheme() (localStorage +
 * <html data-theme>), so a switch here repaints the whole page live and stays
 * in sync with the Settings modal.
 */
export const ThemePicker: React.FC<ThemePickerProps> = ({ compact = false }) => {
  const [theme, setTheme] = useTheme();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const active = getThemeMeta(theme);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        rootRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    // Move focus to the selected option for keyboard users.
    rootRef.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]')?.focus();
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const onListKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const options = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    const i = options.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? (i + 1) % options.length : (i - 1 + options.length) % options.length;
    options[next]?.focus();
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={`Sky theme: ${active.label}`}
        title="Change sky theme"
        className={
          compact
            ? 'inline-flex h-8 w-8 items-center justify-center rounded-full border border-line bg-surface/70 text-ink-muted transition hover:border-line-strong hover:text-ink'
            : 'inline-flex min-h-[28px] items-center gap-1.5 whitespace-nowrap rounded-full border border-line bg-surface/70 px-2.5 text-xs font-medium text-ink-soft transition hover:border-line-strong hover:text-ink'
        }
      >
        {compact ? (
          <Palette className="h-4 w-4" aria-hidden="true" />
        ) : (
          <>
            <Palette className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
            <span>{active.label}</span>
            <ChevronDown className={`h-3.5 w-3.5 text-ink-muted transition ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
          </>
        )}
      </button>

      {open && (
        <div
          id={listId}
          role="listbox"
          aria-label="Sky theme"
          onKeyDown={onListKey}
          className={`motion-pop z-50 rounded-xl border border-line-strong bg-overlay p-1.5 shadow-2xl shadow-black/30 ${
            // Compact (mobile): a full-width sheet under the navbar, never off-screen on 360px.
            compact ? 'fixed inset-x-3 top-[60px]' : 'absolute right-0 top-full mt-2 w-64'
          }`}
        >
          {THEMES.map((t) => {
            const selected = t.id === theme;
            return (
              <button
                key={t.id}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => {
                  setTheme(t.id);
                  setOpen(false);
                }}
                className={`flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm transition ${
                  selected ? 'bg-raised text-ink' : 'text-ink-soft hover:bg-raised hover:text-ink'
                }`}
              >
                <span
                  className="h-5 w-5 shrink-0 rounded-full border border-line-strong"
                  style={{ backgroundImage: skyGradientCss(t.id) }}
                  aria-hidden="true"
                />
                <span className="flex-1">
                  {t.label}
                  {t.isDefault && <span className="ml-1 text-xs text-ink-dim">(Default)</span>}
                </span>
                {selected && <Check className="h-4 w-4 text-brand-highlight" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
