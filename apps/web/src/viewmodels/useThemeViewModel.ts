import { useEffect, useSyncExternalStore } from 'react';
import { ThemeViewModel, themeStorageKey } from '../models/theme.js';

const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
const theme = new ThemeViewModel({
  read: () => {
    try {
      return localStorage.getItem(themeStorageKey);
    } catch {
      return 'system';
    }
  },
  write: (mode) => localStorage.setItem(themeStorageKey, mode),
  systemDark: () => systemTheme.matches,
  observeSystem: (listener) => {
    systemTheme.addEventListener('change', listener);
    return () => systemTheme.removeEventListener('change', listener);
  },
  observeStorage: (listener) => {
    const changed = (event: StorageEvent) => {
      if (event.key === themeStorageKey || event.key === null) listener();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  },
});
export function useThemeViewModel() {
  const state = useSyncExternalStore(theme.subscribe, theme.getSnapshot);
  useEffect(() => {
    document.documentElement.dataset.theme = state.resolved;
    document.documentElement.style.colorScheme = state.resolved;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', state.resolved === 'dark' ? '#101820' : '#f3f6fa');
  }, [state.resolved]);
  return { ...state, setMode: theme.setMode };
}
