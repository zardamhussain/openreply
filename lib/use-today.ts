"use client";

import { useSyncExternalStore } from "react";

function localDay() {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Midnight passes in an open tab; look again every minute and on return. */
function watch(onChange: () => void) {
  const timer = window.setInterval(onChange, 60_000);
  document.addEventListener("visibilitychange", onChange);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", onChange);
  };
}

/**
 * Today as the viewer's calendar has it (YYYY-MM-DD). Null while rendering on
 * the server, which does not know the viewer's time zone.
 */
export function useToday(): string | null {
  return useSyncExternalStore(watch, localDay, () => null);
}
