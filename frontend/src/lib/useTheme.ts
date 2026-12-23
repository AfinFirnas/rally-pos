import { useCallback, useEffect, useState } from 'react';
import {
  THEME_CHANGE_EVENT,
  getActiveTheme,
  getThemeMeta,
  isThemeId,
  setTheme,
  toggleDarkLightTheme,
  type ThemeId,
} from './theme';

/** Active Sky Hours theme plus a setter that applies + persists it app-wide. */
export function useTheme(): [ThemeId, (id: ThemeId) => void] {
  const [theme, setThemeState] = useState<ThemeId>(() => getActiveTheme());

  useEffect(() => {
    const onChange = (e: Event) => {
      const next = (e as CustomEvent<unknown>).detail;
      if (isThemeId(next)) setThemeState(next);
    };
    window.addEventListener(THEME_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, onChange);
  }, []);

  const update = useCallback((id: ThemeId) => {
    setThemeState(setTheme(id));
  }, []);

  return [theme, update];
}

/** Dark/Light view of the active sky, for the public pages' toggle. */
export function useDarkLightTheme() {
  const [theme] = useTheme();
  const isDark = getThemeMeta(theme).colorScheme === 'dark';
  // useTheme() picks up the new sky from THEME_CHANGE_EVENT.
  const toggleDarkLight = useCallback(() => {
    toggleDarkLightTheme();
  }, []);
  return { theme, isDark, isLight: !isDark, toggleDarkLight };
}
