// V2 主题系统（Apple Notes × Bear 原生纯净双主题：温润宣纸 paper / 静夜碳墨 dark）
// - 默认偏好为 'system'（自动跟随操作系统 prefers-color-scheme，并实时响应系统日夜切换）；
// - 用户手动切换后持久化到 localStorage，亦可随时切回 'system'；
// - 配合 index.html <head> 同步预涂脚本，首帧渲染零黑闪/白闪。
import { useEffect, useState } from 'react';

export type V2Theme = 'dark' | 'paper';
export type V2ThemePreference = 'system' | V2Theme;

const THEME_KEY = 'shinian.v2-theme';
const EVENT = 'shinian:v2-theme';

function detectSystemTheme(): V2Theme {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'paper';
    }
  } catch {
    /* ignore */
  }
  return 'paper';
}

export function readV2ThemePreference(): V2ThemePreference {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'paper' || saved === 'system') return saved;
  } catch {
    /* ignore */
  }
  return 'system';
}

export function resolveEffectiveTheme(pref: V2ThemePreference = readV2ThemePreference()): V2Theme {
  if (pref === 'dark' || pref === 'paper') return pref;
  return detectSystemTheme();
}

export function readV2Theme(): V2Theme {
  return resolveEffectiveTheme(readV2ThemePreference());
}

let themeSwitchFrame: number | null = null;

export function applyV2ThemeToDocument(theme: V2Theme): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  const previous = root.dataset.v2Theme;
  const isRuntimeSwitch = Boolean(previous && previous !== theme);

  if (isRuntimeSwitch && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    root.dataset.themeSwitching = 'true';
    if (themeSwitchFrame !== null) {
      window.cancelAnimationFrame(themeSwitchFrame);
    }
    themeSwitchFrame = window.requestAnimationFrame(() => {
      themeSwitchFrame = window.requestAnimationFrame(() => {
        delete root.dataset.themeSwitching;
        themeSwitchFrame = null;
      });
    });
  }

  root.dataset.v2Theme = theme;
  root.style.colorScheme = theme === 'dark' ? 'dark' : 'light';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', theme === 'dark' ? '#191a1e' : '#faf9f5');
  }
}

export function setV2ThemePreference(next: V2ThemePreference): V2Theme {
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* ignore */
  }
  const resolved = resolveEffectiveTheme(next);
  applyV2ThemeToDocument(resolved);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(EVENT));
  }
  return resolved;
}

export function useV2Theme(): [V2Theme, (t: V2ThemePreference) => void] {
  const [theme, setTheme] = useState<V2Theme>(() => {
    const initial = readV2Theme();
    applyV2ThemeToDocument(initial);
    return initial;
  });

  useEffect(() => {
    applyV2ThemeToDocument(theme);
  }, [theme]);

  useEffect(() => {
    const sync = () => {
      const next = readV2Theme();
      applyV2ThemeToDocument(next);
      setTheme(next);
    };
    window.addEventListener(EVENT, sync);
    window.addEventListener('storage', sync);

    let mql: MediaQueryList | null = null;
    const onSystemChange = () => {
      if (readV2ThemePreference() === 'system') {
        sync();
      }
    };
    if (typeof window.matchMedia === 'function') {
      mql = window.matchMedia('(prefers-color-scheme: dark)');
      mql.addEventListener?.('change', onSystemChange);
    }

    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener('storage', sync);
      mql?.removeEventListener?.('change', onSystemChange);
    };
  }, []);

  function change(next: V2ThemePreference) {
    const resolved = setV2ThemePreference(next);
    setTheme(resolved);
  }

  return [theme, change];
}
