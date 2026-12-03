import { describe, expect, it } from "vitest";
import { scheduledInstants } from "@/lib/posts/time";

describe("publication wall time", () => {
  it("rejects a spring gap and impossible date", () => {
    expect(scheduledInstants("2026-03-08T02:30", "America/New_York")).toEqual(
      [],
    );
    expect(scheduledInstants("2026-02-30T12:00", "UTC")).toEqual([]);
  });
  it("offers both fall offsets in chronological order", () => {
    expect(
      scheduledInstants("2026-11-01T01:30", "America/New_York").map((d) =>
        d.toISOString(),
      ),
    ).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]);
  });
  it("preserves half-hour offsets", () => {
    expect(
      scheduledInstants("2026-12-04T10:00", "Asia/Kolkata")[0].toISOString(),
    ).toBe("2026-12-04T04:30:00.000Z");
  });
});
