"use client";

import type { DashboardStats } from "@/app/api/dashboard/stats/route";
import type { BucketUnit } from "@/lib/date-range";
import type { StaticMessageKey } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/provider";

const PER_UNIT: Record<BucketUnit, StaticMessageKey> = {
  hour: "Per hour",
  day: "Per day",
  week: "Per week",
  month: "Per month",
};

/** More bars than this leave no room for a number and a date on each. */
const MAX_LABELLED = 7;

/** Messages sent over the chosen dates, as bars. */
export default function MessageChart({
  chart: { unit, bars },
  title,
}: {
  chart: DashboardStats["chart"];
  title: string;
}) {
  const { t, locale } = useI18n();
  const highest = Math.max(...bars.map((bar) => bar.count));
  const labelled = bars.length <= MAX_LABELLED;

  function name(start: string) {
    return new Date(start).toLocaleString(
      locale,
      unit === "hour"
        ? { hour: "numeric" }
        : unit === "month"
          ? { month: "short", year: "numeric" }
          : labelled && unit === "day"
            ? { weekday: "short" }
            : { month: "short", day: "numeric" }
    );
  }

  return (
    <div className="panel flex flex-col rounded p-4 sm:p-6">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      {highest === 0 ? (
        <p className="py-8 text-center text-sm text-muted">
          {t("No messages sent in this period.")}
        </p>
      ) : (
        <>
          <p className="mb-6 mt-1 text-xs text-muted">
            {t(PER_UNIT[unit])}
            {!labelled &&
              ` · ${t("Highest: {count}", { count: highest.toLocaleString(locale) })}`}
          </p>
          <ul
            aria-label={title}
            className={`flex min-h-40 flex-1 items-stretch ${labelled ? "gap-1.5 sm:gap-2" : "gap-0.5 sm:gap-1"}`}
          >
            {bars.map(({ start, count }) => (
              <li
                key={start}
                title={`${name(start)}: ${count.toLocaleString(locale)}`}
                className="flex min-w-0 flex-1 flex-col items-center gap-2"
              >
                <span
                  className={
                    labelled ? "text-xs font-medium text-muted" : "sr-only"
                  }
                >
                  {!labelled && `${name(start)}: `}
                  {count.toLocaleString(locale)}
                </span>
                {/* The bar is positioned in a wrapper that fills the column's
                    free space, which a percentage height can refer to. */}
                <div className="relative w-full flex-1">
                  <div
                    className={`absolute inset-x-0 bottom-0 rounded-sm ${count ? "min-h-1 bg-accent" : "h-px bg-border-hover"}`}
                    style={
                      count ? { height: `${(count / highest) * 100}%` } : undefined
                    }
                  />
                </div>
                {labelled && (
                  <span className="w-full truncate text-center text-[10px] text-muted">
                    {name(start)}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {!labelled && (
            <div
              aria-hidden="true"
              className="mt-2 flex justify-between text-[10px] text-muted"
            >
              <span>{name(bars[0].start)}</span>
              <span>{name(bars[Math.floor((bars.length - 1) / 2)].start)}</span>
              <span>{name(bars[bars.length - 1].start)}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
