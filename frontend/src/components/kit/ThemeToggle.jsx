// Theme switch (F1): light, dark or follow the system; the choice is stored and applied as data-theme on <html>.
import { useEffect, useState } from 'react';

const KEY = 'aegis-theme';
const ORDER = ['system', 'light', 'dark'];

export function applyTheme(/** @type {string} */ mode) {
  if (mode === 'light' || mode === 'dark')
    document.documentElement.setAttribute('data-theme', mode);
  else document.documentElement.removeAttribute('data-theme');
}

export function ThemeToggle() {
  const [mode, setMode] = useState(() => localStorage.getItem(KEY) ?? 'system');
  useEffect(() => {
    applyTheme(mode);
    localStorage.setItem(KEY, mode);
  }, [mode]);
  const next = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
  return (
    <button
      type="button"
      className="min-h-6 rounded border border-line px-2 py-1 text-xs"
      onClick={() => setMode(next)}
      aria-label={`Theme: ${mode}. Switch to ${next}`}
    >
      Theme: {mode}
    </button>
  );
}
