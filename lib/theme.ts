export type Theme = "system" | "light" | "dark";

export const THEME_KEY = "openreply:theme";

/** Runs in <head> before first paint, so a saved choice never flashes. */
export const THEME_SCRIPT = `try{var t=localStorage.getItem("${THEME_KEY}");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;

/** The next choice. Leaving "system" always flips what is on screen. */
export function nextTheme(current: Theme, systemIsDark: boolean): Theme {
  const opposite = systemIsDark ? "light" : "dark";
  if (current === "system") return opposite;
  return current === opposite ? (systemIsDark ? "dark" : "light") : "system";
}
