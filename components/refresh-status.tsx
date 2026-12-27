"use client";

import Link from "next/link";
import { useState } from "react";
import { useI18n } from "@/lib/i18n/provider";
import type { Freshness } from "@/lib/provider-data/freshness";

/** When saved Instagram data was last updated, why it may be old, and a refresh. */
export default function RefreshStatus({
  freshness,
  onRefresh,
}: {
  freshness: Freshness | null | undefined;
  onRefresh: () => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [asking, setAsking] = useState(false);
  if (!freshness?.updatedAt) return null;

  const updated = new Date(freshness.updatedAt);
  const isToday = updated.toDateString() === new Date().toDateString();
  const time = updated.toLocaleString(locale, {
    ...(isToday ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
  const busy = asking || freshness.refreshing;
  const { error } = freshness;

  async function handleClick() {
    setAsking(true);
    await onRefresh();
    setAsking(false);
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
      <span>{t("Updated {time}", { time })}</span>
      <button
        type="button"
        onClick={() => void handleClick()}
        disabled={busy}
        className="py-1 text-foreground hover:text-accent disabled:text-muted"
      >
        {busy ? t("Refreshing…") : t("Refresh")}
      </button>
      {error && (
        <span role="alert" className="text-error">
          {error.code === "EXPIRED" ? (
            <Link href="/settings" className="underline">
              {t("This account's session expired. Reconnect it in Settings.")}
            </Link>
          ) : error.code === "RATE_LIMITED" ? (
            t("Instagram is limiting requests. Showing saved data.")
          ) : (
            t("Could not refresh. Showing saved data.")
          )}
        </span>
      )}
    </div>
  );
}
