import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTheme, THEME_KEY, THEME_SCRIPT } from "../lib/theme";

function runScript(getItem: (key: string) => string | null) {
  const dataset: Record<string, string> = {};
  vi.stubGlobal("localStorage", { getItem });
  vi.stubGlobal("document", { documentElement: { dataset } });
  new Function(THEME_SCRIPT)();
  return dataset.theme;
}

describe("theme", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("changes what is on screen on the first click, then returns to system", () => {
    expect(nextTheme("system", false)).toBe("dark");
    expect(nextTheme("dark", false)).toBe("light");
    expect(nextTheme("light", false)).toBe("system");

    expect(nextTheme("system", true)).toBe("light");
    expect(nextTheme("light", true)).toBe("dark");
    expect(nextTheme("dark", true)).toBe("system");
  });

  it("applies a saved choice before paint and ignores anything else", () => {
    expect(runScript((key) => (key === THEME_KEY ? "dark" : null))).toBe("dark");
    expect(runScript(() => "light")).toBe("light");
    expect(runScript(() => null)).toBeUndefined();
    expect(runScript(() => "purple")).toBeUndefined();
  });

  it("falls back to the system theme when storage throws", () => {
    expect(
      runScript(() => {
        throw new Error("blocked");
      })
    ).toBeUndefined();
  });
});
