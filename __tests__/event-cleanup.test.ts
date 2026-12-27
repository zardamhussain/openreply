import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { executeRaw } = vi.hoisted(() => ({ executeRaw: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ prisma: { $executeRaw: executeRaw } }));

import { eventRetentionDays, startEventCleanup } from "@/lib/ops/event-cleanup";

const ENABLED = "OPERATIONAL_EVENT_CLEANUP_ENABLED";
const DAYS = "OPERATIONAL_EVENT_RETENTION_DAYS";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  executeRaw.mockReset().mockResolvedValue(0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("eventRetentionDays", () => {
  it.each([{}, { [DAYS]: "30" }, { [ENABLED]: "false" }, { [ENABLED]: "1" }])(
    "is off for %j",
    (env) => expect(eventRetentionDays(env)).toBeNull()
  );
  it("defaults to 30 days and accepts another period", () => {
    expect(eventRetentionDays({ [ENABLED]: "true" })).toBe(30);
    expect(eventRetentionDays({ [ENABLED]: "true", [DAYS]: "90" })).toBe(90);
  });
  it.each(["0", "-5", "1.5", "a month"])("refuses to run for %j days", (days) =>
    expect(eventRetentionDays({ [ENABLED]: "true", [DAYS]: days })).toBeNull()
  );
});

describe("startEventCleanup", () => {
  it("deletes nothing by default", async () => {
    vi.stubEnv(ENABLED, undefined);
    startEventCleanup();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(executeRaw).not.toHaveBeenCalled();
  });
  it("runs hourly when enabled, until stopped", async () => {
    vi.stubEnv(ENABLED, "true");
    const stop = startEventCleanup();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(executeRaw).toHaveBeenCalledTimes(3);
    stop();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(executeRaw).toHaveBeenCalledTimes(3);
  });
});
