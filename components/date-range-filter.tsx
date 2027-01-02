"use client";

import { useState } from "react";
import {
  addDays,
  MIN_DAY,
  RANGE_LABELS,
  type DayRange,
  type RangeChoice,
  type RangeId,
} from "@/lib/date-range";
import { useI18n } from "@/lib/i18n/provider";

const FIELD =
  "rounded-xl border border-border bg-surface px-3 py-2 text-sm text-foreground outline-none transition-colors focus:border-accent/40";
const LABEL = "text-xs font-semibold uppercase tracking-wide text-muted";

/** Choose the days the numbers on Home cover. */
export default function DateRangeFilter({
  range,
  days,
  today,
  onChange,
}: {
  range: RangeChoice;
  days: DayRange | null;
  today: string | null;
  onChange: (range: RangeChoice) => void;
}) {
  const { t } = useI18n();

  function choose(id: RangeId) {
    if (id !== "custom") return onChange({ id });
    if (!days) return;
    // Start from what is on screen.
    onChange({ id, from: days.from ?? addDays(days.to, -29), to: days.to });
  }

  return (
    <>
      <label className="flex flex-col gap-2 text-sm">
        <span className={LABEL}>{t("Dates")}</span>
        <select
          value={range.id}
          onChange={(event) => choose(event.target.value as RangeId)}
          className={`min-w-40 ${FIELD}`}
        >
          {(Object.keys(RANGE_LABELS) as RangeId[]).map((id) => (
            <option key={id} value={id}>
              {t(RANGE_LABELS[id])}
            </option>
          ))}
        </select>
      </label>
      {range.id === "custom" && today && (
        <CustomDates
          key={`${range.from} ${range.to}`}
          from={range.from}
          to={range.to}
          today={today}
          onApply={(from, to) => onChange({ id: "custom", from, to })}
        />
      )}
    </>
  );
}

/**
 * Applied with a button: while a year is being typed the field already holds
 * valid dates, and each would load. The browser explains an impossible pair.
 */
function CustomDates({
  from,
  to,
  today,
  onApply,
}: {
  from: string;
  to: string;
  today: string;
  onApply: (from: string, to: string) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState({ from, to });
  const fields = [
    { name: "from", label: t("From"), min: MIN_DAY },
    { name: "to", label: t("To"), min: draft.from || MIN_DAY },
  ] as const;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onApply(draft.from, draft.to);
      }}
      className="flex flex-wrap items-end gap-3"
    >
      {fields.map(({ name, label, min }) => (
        <label key={name} className="flex min-w-36 flex-1 flex-col gap-2 text-sm">
          <span className={LABEL}>{label}</span>
          <input
            type="date"
            required
            min={min}
            max={today}
            value={draft[name]}
            onChange={(event) =>
              setDraft({ ...draft, [name]: event.target.value })
            }
            className={`w-full ${FIELD}`}
          />
        </label>
      ))}
      <button
        type="submit"
        className="rounded bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:bg-accent-hover"
      >
        {t("Apply")}
      </button>
    </form>
  );
}
