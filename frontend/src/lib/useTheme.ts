import { useCallback, useEffect, useState } from 'react';
import { THEME_CHANGE_EVENT, getActiveTheme, isThemeId, setTheme, type ThemeId } from './theme';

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
