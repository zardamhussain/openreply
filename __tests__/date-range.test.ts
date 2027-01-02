import { describe, expect, it } from "vitest";
import {
  chartBuckets,
  dayIn,
  periodQuery,
  readPeriod,
  readRange,
  resolveRange,
  startOfDay,
} from "../lib/date-range";

const INDIA = "Asia/Kolkata";
const read = (query: string) => readRange(new URLSearchParams(query));
const iso = (day: string, zone: string) => startOfDay(day, zone).toISOString();

describe("the range in the page URL", () => {
  it("falls back to 30 days for anything missing or impossible", () => {
    for (const query of [
      "", "range=", "range=year", "range=toString", "range=custom", "range=custom&from=2026-12-01",
      "range=custom&from=2026-12-09&to=2026-12-01", "range=custom&from=2026-02-30&to=2026-03-01",
      "range=custom&from=0002-01-01&to=2026-03-01",
    ])
      expect(read(query), query).toEqual({ id: "30d" });
    expect(read("range=7d&from=x")).toEqual({ id: "7d" });
    expect(read("range=custom&from=2026-12-01&to=2026-12-01")).toEqual({ id: "custom", from: "2026-12-01", to: "2026-12-01" });
  });

  it("counts today as one of the days, and starts the month on the 1st", () => {
    const days = (id: string, today: string) => resolveRange(read(`range=${id}`), today);
    expect(days("today", "2027-01-02")).toEqual({ from: "2027-01-02", to: "2027-01-02" });
    expect(days("7d", "2027-01-02")).toEqual({ from: "2026-12-27", to: "2027-01-02" });
    expect(days("30d", "2027-01-02").from).toBe("2026-12-04");
    expect(days("90d", "2027-01-02").from).toBe("2026-10-05");
    expect(days("month", "2027-01-01")).toEqual({ from: "2027-01-01", to: "2027-01-01" });
    expect(days("month", "2028-02-29").from).toBe("2028-02-01");
    expect(days("all", "2027-01-02")).toEqual({ from: null, to: "2027-01-02" });
  });
});

describe("day boundaries in the viewer's time zone", () => {
  it("starts a day in India at 18:30 UTC the day before", () => {
    expect(iso("2027-01-01", INDIA)).toBe("2026-12-31T18:30:00.000Z");
    // The name browsers still report.
    expect(iso("2027-01-01", "Asia/Calcutta")).toBe("2026-12-31T18:30:00.000Z");
    expect(dayIn(new Date("2026-12-31T18:29:59Z"), INDIA)).toBe("2026-12-31");
    expect(dayIn(new Date("2026-12-31T18:30:00Z"), INDIA)).toBe("2027-01-01");
  });

  it("handles clock changes, also one that skips midnight, and far-off zones", () => {
    expect(iso("2026-03-29", "Europe/London")).toBe("2026-03-29T00:00:00.000Z");
    expect(iso("2026-03-30", "Europe/London")).toBe("2026-03-29T23:00:00.000Z");
    expect(iso("2026-10-25", "Europe/London")).toBe("2026-10-24T23:00:00.000Z");
    expect(iso("2026-10-26", "Europe/London")).toBe("2026-10-26T00:00:00.000Z");
    // Cairo's clock goes from 23:59 to 01:00.
    expect(iso("2026-04-24", "Africa/Cairo")).toBe("2026-04-23T22:00:00.000Z");
    expect(iso("2026-06-01", "Pacific/Kiritimati")).toBe("2026-05-31T10:00:00.000Z");
    expect(iso("2026-06-01", "Pacific/Pago_Pago")).toBe("2026-06-01T11:00:00.000Z");
  });
});

describe("the period an API request asks for", () => {
  const now = new Date("2026-12-31T20:00:00Z"); // Already 1 January in India.
  const period = (query: Record<string, string>) => readPeriod(new URLSearchParams(query), now);

  it("runs from the start of the first day to the end of the last", () => {
    expect(period(periodQuery({ from: "2026-12-26", to: "2027-01-01" }, INDIA))).toMatchObject({
      start: new Date("2026-12-25T18:30:00Z"),
      end: new Date("2027-01-01T18:30:00Z"),
    });
    expect(period(periodQuery({ from: null, to: "2027-01-01" }, INDIA))).toMatchObject({ start: null, days: { from: null } });
    expect(period({ tz: INDIA })?.days.to).toBe("2027-01-01");
    expect(period({})?.days.to).toBe("2026-12-31");
  });

  it("rejects days and zones that do not exist, and cuts off the future", () => {
    for (const query of [
      { tz: "Mars/Base" }, { from: "2026-02-30" }, { from: "x" }, { to: "2026-1-1" },
      { from: "2026-12-10", to: "2026-12-09" }, { from: "2027-05-01", to: "2027-06-01" },
    ] as Record<string, string>[])
      expect(period(query), JSON.stringify(query)).toBeNull();
    expect(period({ from: "2026-12-01", to: "9999-01-01" })?.days.to).toBe("2027-01-01");
  });
});

describe("chart bars", () => {
  const bars = (from: string, to: string, zone = INDIA) => {
    const { unit, starts } = chartBuckets(from, to, zone);
    return [unit, starts.length];
  };
  it("shows hours, days, weeks or months by length", () => {
    expect(bars("2027-01-01", "2027-01-01")).toEqual(["hour", 24]);
    expect(bars("2026-10-25", "2026-10-25", "Europe/London")).toEqual(["hour", 25]);
    expect(bars("2026-12-26", "2027-01-01")).toEqual(["day", 7]);
    expect(bars("2026-12-01", "2026-12-31")).toEqual(["day", 31]);
    expect(bars("2026-12-01", "2027-01-01")).toEqual(["week", 5]);
    expect(bars("2026-10-04", "2027-01-01")).toEqual(["week", 13]);
    expect(bars("2026-01-31", "2027-01-01")).toEqual(["month", 13]);
  });
  it("starts months on the 1st after a partial first one", () => {
    expect(chartBuckets("2026-01-31", "2026-12-31", INDIA).starts.slice(0, 3).map((d) => dayIn(d, INDIA)))
      .toEqual(["2026-01-31", "2026-02-01", "2026-03-01"]);
  });
});
