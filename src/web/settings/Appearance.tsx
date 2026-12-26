import { useState } from 'react';
import { applyTheme, savedTheme } from '../common.tsx';
import type { Theme } from '../common.tsx';

export function Appearance() {
  const [theme, setTheme] = useState<Theme>(savedTheme());
  const pick = (next: Theme) => {
    applyTheme(next);
    setTheme(next);
  };
  return (
    <div className="settings">
      <h2>Оформление</h2>
      <div className="wide segmented theme-switch">
        <button type="button" className={theme === 'dark' ? 'active' : undefined} onClick={() => pick('dark')}>
          Тёмная
        </button>
        <button type="button" className={theme === 'light' ? 'active' : undefined} onClick={() => pick('light')}>
          Светлая
        </button>
      </div>
    </div>
  );
}
