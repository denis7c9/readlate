import { useEffect, useState, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'lingoreader_theme';
const SYSTEM_QUERY = '(prefers-color-scheme: dark)';
type Theme = 'dark' | 'light' | 'paper';

function subscribeToSystemTheme(onChange: () => void) {
  const media = window.matchMedia(SYSTEM_QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

function getSystemTheme() {
  return window.matchMedia(SYSTEM_QUERY).matches;
}

export function useTheme() {
  const [preference, setPreference] = useState<Theme | null>(() => {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === 'dark' || saved === 'light' || saved === 'paper' ? saved : null;
  });
  const systemDark = useSyncExternalStore(subscribeToSystemTheme, getSystemTheme);
  const isDarkMode = preference === null ? systemDark : preference === 'dark';
  const isPaper = preference === 'paper';

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDarkMode);
    document.documentElement.classList.toggle('paper', isPaper);
    document.documentElement.style.colorScheme = isDarkMode ? 'dark' : 'light';
    document.querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', isDarkMode ? '#101825' : isPaper ? '#fff3ce' : '#f8fafc');
  }, [isDarkMode, isPaper]);

  const chooseTheme = (next: Theme) => {
    localStorage.setItem(STORAGE_KEY, next);
    setPreference(next);
  };

  return {
    isDarkMode, isPaper,
    toggleTheme: () => chooseTheme(isDarkMode ? 'light' : 'dark'),
    togglePaper: () => chooseTheme(isPaper ? 'light' : 'paper'),
  };
}
