"use client";

import { useSyncExternalStore } from "react";
import { useI18n } from "@/lib/i18n/provider";
import { nextTheme, THEME_KEY, type Theme } from "@/lib/theme";

const listeners = new Set<() => void>();

function getTheme(): Theme {
  const value = document.documentElement.dataset.theme;
  return value === "light" || value === "dark" ? value : "system";
}

function applyTheme(theme: Theme) {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  for (const listener of listeners) listener();
}

// Another tab changed the choice.
function onStorage(event: StorageEvent) {
  if (event.key !== THEME_KEY && event.key !== null) return;
  applyTheme(
    event.newValue === "light" || event.newValue === "dark"
      ? event.newValue
      : "system"
  );
}

function subscribe(onChange: () => void) {
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

const LABELS = {
  system: "Theme: system",
  light: "Theme: light",
  dark: "Theme: dark",
} as const;

const ICONS: Record<Theme, React.ReactNode> = {
  system: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" />
    </>
  ),
  light: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  dark: <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" />,
};

export default function ThemeToggle() {
  const { t } = useI18n();
  const theme = useSyncExternalStore(subscribe, getTheme, () => "system" as Theme);
  const label = t(LABELS[theme]);

  function toggle() {
    const next = nextTheme(
      theme,
      window.matchMedia("(prefers-color-scheme: dark)").matches
    );
    try {
      if (next === "system") window.localStorage.removeItem(THEME_KEY);
      else window.localStorage.setItem(THEME_KEY, next);
    } catch {
      // Storage can throw in private modes; the choice then lasts for this page.
    }
    applyTheme(next);
  }

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={label}
      title={label}
      className="inline-grid h-9 w-9 shrink-0 place-items-center rounded text-muted hover:bg-surface-hover hover:text-foreground"
    >
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        className="h-[18px] w-[18px] fill-none stroke-current"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {ICONS[theme]}
      </svg>
    </button>
  );
}
