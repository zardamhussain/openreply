/**
 * The date range on Home. The browser turns a choice like "Last 7 days" into
 * calendar days of the viewer; the server turns those days into instants in the
 * viewer's time zone. Pure and browser-safe.
 */
import type { StaticMessageKey } from "@/lib/i18n/core";

export const RANGE_LABELS = {
  today: "Today",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  month: "This month",
  all: "All time",
  custom: "Custom",
} as const satisfies Record<string, StaticMessageKey>;

export type RangeId = keyof typeof RANGE_LABELS;
export const DEFAULT_RANGE = "30d" satisfies RangeId;

/** Before Instagram existed. Also bounds how many chart bars a URL can ask for. */
export const MIN_DAY = "2010-01-01";

/** Calendar days as YYYY-MM-DD, both included. `from` is null for all time. */
export interface DayRange {
  from: string | null;
  to: string;
}

export type RangeChoice =
  | { id: Exclude<RangeId, "custom"> }
  | { id: "custom"; from: string; to: string };

const DAY_MS = 86_400_000;

export function isDay(value: string | null | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < MIN_DAY)
    return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value
  );
}

export function addDays(day: string, count: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/** The choice in a page URL. Anything unusable is the default. */
export function readRange(params: { get(name: string): string | null }): RangeChoice {
  const id = params.get("range");
  if (id === "custom") {
    const from = params.get("from");
    const to = params.get("to");
    if (isDay(from) && isDay(to) && from <= to) return { id, from, to };
  } else if (id && Object.hasOwn(RANGE_LABELS, id)) {
    return { id: id as Exclude<RangeId, "custom"> };
  }
  return { id: DEFAULT_RANGE };
}

export function resolveRange(range: RangeChoice, today: string): DayRange {
  switch (range.id) {
    case "today":
      return { from: today, to: today };
    case "7d":
      return { from: addDays(today, -6), to: today };
    case "30d":
      return { from: addDays(today, -29), to: today };
    case "90d":
      return { from: addDays(today, -89), to: today };
    case "month":
      return { from: `${today.slice(0, 7)}-01`, to: today };
    case "all":
      return { from: null, to: today };
    case "custom":
      return { from: range.from, to: range.to };
  }
}

const clocks = new Map<string, Intl.DateTimeFormat>();

/** Minutes and seconds matter: India is at +5:30. */
function wallClock(time: number, timeZone: string) {
  let clock = clocks.get(timeZone);
  if (!clock) {
    clock = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    clocks.set(timeZone, clock);
  }
  const part = Object.fromEntries(
    clock.formatToParts(time).map(({ type, value }) => [type, value])
  );
  return {
    day: `${part.year}-${part.month}-${part.day}`,
    time: `${part.hour}:${part.minute}:${part.second}`,
  };
}

export function dayIn(date: Date, timeZone: string): string {
  return wallClock(date.getTime(), timeZone).day;
}

/** The first instant of a calendar day in a time zone. */
export function startOfDay(day: string, timeZone: string): Date {
  const utcMidnight = Date.parse(`${day}T00:00:00Z`);
  // A clock change that day gives two offsets to try. The earliest instant that
  // falls on the day is its start, also where the clock skips midnight.
  const starts = [-DAY_MS, DAY_MS]
    .map((away) => {
      const near = utcMidnight + away;
      const wall = wallClock(near, timeZone);
      const offset = Date.parse(`${wall.day}T${wall.time}Z`) - near;
      return utcMidnight - offset;
    })
    .filter((start) => wallClock(start, timeZone).day === day);
  return new Date(starts.length ? Math.min(...starts) : utcMidnight);
}

/** What the API routes read from `from`, `to` and `tz`. */
export interface Period {
  days: DayRange;
  timeZone: string;
  /** Included. Null for all time. */
  start: Date | null;
  /** Not included: the start of the day after the last one. */
  end: Date;
}

/** Null when the request names days or a time zone that do not exist. */
export function readPeriod(params: URLSearchParams, now = new Date()): Period | null {
  const timeZone = params.get("tz") ?? "UTC";
  let today: string;
  try {
    today = dayIn(now, timeZone);
  } catch {
    return null;
  }
  const from = params.get("from");
  const asked = params.get("to") ?? today;
  if (!isDay(asked) || (from !== null && !isDay(from))) return null;
  // A viewer's "today" can differ from ours by a moment around midnight.
  const latest = addDays(today, 1);
  const to = asked > latest ? latest : asked;
  if (from !== null && from > to) return null;
  return {
    days: { from, to },
    timeZone,
    start: from === null ? null : startOfDay(from, timeZone),
    end: startOfDay(addDays(to, 1), timeZone),
  };
}

export function periodQuery(days: DayRange, timeZone: string) {
  return {
    ...(days.from ? { from: days.from } : {}),
    to: days.to,
    tz: timeZone,
  };
}

export type BucketUnit = "hour" | "day" | "week" | "month";

/**
 * Chart bars for a run of days: hours for one day, then days, weeks and months,
 * so a longer range does not need more bars than fit on a phone.
 */
export function chartBuckets(
  from: string,
  to: string,
  timeZone: string
): { unit: BucketUnit; starts: Date[] } {
  const count =
    Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
  if (count <= 1) {
    const start = startOfDay(from, timeZone).getTime();
    const end = startOfDay(addDays(from, 1), timeZone).getTime();
    const hours = Math.ceil((end - start) / 3_600_000);
    return {
      unit: "hour",
      starts: Array.from({ length: hours }, (_, i) => new Date(start + i * 3_600_000)),
    };
  }
  const unit = count <= 31 ? "day" : count <= 182 ? "week" : "month";
  const days = [from];
  while (true) {
    const last = days[days.length - 1];
    const next =
      unit === "month"
        ? `${addDays(`${last.slice(0, 7)}-01`, 31).slice(0, 7)}-01`
        : addDays(last, unit === "week" ? 7 : 1);
    if (next > to) break;
    days.push(next);
  }
  return { unit, starts: days.map((day) => startOfDay(day, timeZone)) };
}
