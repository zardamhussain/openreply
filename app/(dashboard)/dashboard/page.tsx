"use client";

/**
 * Home Page
 *
 * Campaign numbers and recent activity, then results from Instagram, all for
 * the dates chosen at the top. The two load separately: the first comes from
 * our own database, the second may wait for Instagram. The account and the dates
 * live in the URL, so reload, back and a copied link keep them.
 */

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useI18n } from "@/lib/i18n/provider";
import { Suspense, useEffect, useState } from "react";
import type { DashboardStats as Stats } from "@/app/api/dashboard/stats/route";
import AccountSelect, { type AccountOption } from "@/components/account-select";
import DateRangeFilter from "@/components/date-range-filter";
import InstagramResults from "@/components/instagram-results";
import MessageChart from "@/components/message-chart";
import { fetchApi, peekApi } from "@/lib/api-cache";
import StatCard from "@/components/stat-card";
import StatusBadge from "@/components/status-badge";
import {
  periodQuery,
  RANGE_LABELS,
  readRange,
  resolveRange,
  type DayRange,
  type RangeChoice,
} from "@/lib/date-range";
import { useToday } from "@/lib/use-today";

type DashboardStats = Stats & { socialAccounts: AccountOption[] };
type StatsResponse = { success: boolean; data: DashboardStats };

function statsUrl(accountId: string, query: Record<string, string>) {
  const params = new URLSearchParams(query);
  if (accountId !== "all") params.set("socialAccountId", accountId);
  return `/api/dashboard/stats?${params}`;
}

/** Next.js picks this up in useSearchParams without asking the server. */
function updateUrl(changes: Record<string, string | null>) {
  const params = new URLSearchParams(window.location.search);
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) params.delete(name);
    else params.set(name, value);
  }
  window.history.pushState(null, "", `?${params}`);
}

function formatDays({ from, to }: DayRange, locale: string) {
  if (!from) return null;
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).formatRange(Date.parse(from), Date.parse(to));
}

export default function HomePage() {
  // useSearchParams needs the boundary in a production build.
  return (
    <Suspense fallback={<CampaignSkeleton />}>
      <Home />
    </Suspense>
  );
}

function Home() {
  const { t, locale } = useI18n();
  const params = useSearchParams();
  const today = useToday();
  // The last answer, whatever it was for: the greeting and account list stay
  // while another account or range loads.
  const [known, setKnown] = useState<DashboardStats | null>(null);
  // `stats` is null when the request for `url` failed.
  const [loaded, setLoaded] = useState<{
    url: string;
    stats: DashboardStats | null;
  } | null>(null);

  const range = readRange(params);
  const days = today ? resolveRange(range, today) : null;
  const period = days && formatDays(days, locale);
  const title =
    range.id === "custom" && period ? period : t(RANGE_LABELS[range.id]);
  const query =
    days &&
    periodQuery(days, Intl.DateTimeFormat().resolvedOptions().timeZone);

  // An account that is no longer connected is as good as none.
  const asked = params.get("account") ?? "all";
  const accountId =
    known && !known.socialAccounts.some((account) => account.id === asked)
      ? "all"
      : asked;
  const url = query && statsUrl(accountId, query);

  useEffect(() => {
    if (!url) return;
    let current = true;
    fetchApi<StatsResponse>(url)
      .then((payload) => (payload.success ? payload.data : null))
      .catch(() => null)
      .then((stats) => {
        if (!current) return;
        setLoaded({ url, stats });
        if (stats) setKnown(stats);
      });
    return () => {
      current = false;
    };
  }, [url]);

  const stats = !url
    ? undefined
    : loaded?.url === url
      ? loaded.stats
      : peekApi<StatsResponse>(url)?.data;
  const shown = known ?? stats;
  const accounts = shown?.socialAccounts ?? [];
  // Until the accounts are known, assume Instagram so its data starts loading.
  const showInstagram =
    !shown ||
    accounts.some(
      (account) =>
        account.platform === "INSTAGRAM" &&
        (accountId === "all" || account.id === accountId)
    );

  function setRange(next: RangeChoice) {
    updateUrl({
      range: next.id,
      from: next.id === "custom" ? next.from : null,
      to: next.id === "custom" ? next.to : null,
    });
  }

  return (
    <div className="space-y-8">
      <div className="flex min-h-9 flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        {shown && (
          <div className="min-w-0">
            <h2 className="truncate text-xl font-semibold text-foreground sm:text-2xl">
              {t("Hello, {name}!", { name: shown.userName ?? t("there") })}
            </h2>
            {stats && (
              <p className="mt-1 text-sm text-muted">
                {t(stats.contactsCount === 1 ? "{count} contact" : "{count} contacts", { count: stats.contactsCount.toLocaleString(locale) })}
              </p>
            )}
          </div>
        )}
        <div className="flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-end lg:ml-auto lg:justify-end">
          {accounts.length > 1 && (
            <AccountSelect
              accounts={accounts}
              value={accountId}
              onChange={(id) => updateUrl({ account: id === "all" ? null : id })}
            />
          )}
          <DateRangeFilter
            range={range}
            days={days}
            today={today}
            onChange={setRange}
          />
        </div>
      </div>

      {shown && accounts.length === 0 && (
        <div className="panel flex flex-wrap items-center justify-between gap-3 rounded p-4">
          <p className="text-sm text-foreground">
            {t("Connect an Instagram professional account to launch campaigns.")}
          </p>
          <Link
            href="/settings"
            className="rounded bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:bg-accent-hover"
          >
            {t("Connect")}
          </Link>
        </div>
      )}

      {stats === undefined && <CampaignSkeleton />}
      {stats === null && (
        <p role="alert" className="panel rounded p-6 text-center text-sm text-foreground">
          {t("Could not load campaign numbers. Reload the page to try again.")}
        </p>
      )}
      {stats && (
        <CampaignNumbers
          stats={stats}
          title={title}
          period={range.id === "custom" ? null : period}
        />
      )}

      {showInstagram && query && (
        <InstagramResults
          accountId={accountId}
          query={query}
          period={period}
          onShowAll={() => setRange({ id: "all" })}
        />
      )}
    </div>
  );
}

function CampaignSkeleton() {
  const { t } = useI18n();
  return (
    <div role="status" className="space-y-4">
      <span className="sr-only">{t("Loading…")}</span>
      <div className="h-6" />
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        {[...Array(4)].map((_, i) => (
          <div key={i} className="panel h-[7rem] rounded" />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="panel h-72 rounded" />
        <div className="panel h-72 rounded" />
      </div>
    </div>
  );
}

function CampaignNumbers({
  stats,
  title,
  period,
}: {
  stats: DashboardStats;
  title: string;
  /** The dates behind a title like "Last 7 days". */
  period: string | null;
}) {
  const { t, locale } = useI18n();

  return (
    <section aria-labelledby="campaign-numbers" className="space-y-4">
      <h2 id="campaign-numbers" className="text-base font-semibold text-foreground">
        {title}
        {period && (
          <span className="ml-2 text-sm font-normal text-muted">{period}</span>
        )}
      </h2>
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatCard
          label={t("Messages Sent")}
          value={stats.dmsSent.toLocaleString(locale)}
          note={t("{count} skipped", { count: stats.dmsSkipped.toLocaleString(locale) })}
        />
        <StatCard
          label={t("Failed")}
          value={stats.dmsFailed.toLocaleString(locale)}
        />
        <StatCard
          label={t("Clicks")}
          value={stats.clicks.toLocaleString(locale)}
          note={
            stats.ctr === null
              ? undefined
              : `${stats.ctr.toLocaleString(locale)}${t("% CTR")}`
          }
        />
        <StatCard
          label={t("Active Campaigns")}
          value={stats.activeAutomations.toLocaleString(locale)}
          note={t("Right now")}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <MessageChart
          chart={stats.chart}
          title={t("DMs — {range}", { range: title })}
        />

        <div className="panel rounded p-4 sm:p-6">
          <div className="mb-2 flex items-baseline justify-between gap-3">
            <h3 className="text-sm font-semibold text-foreground">
              {t("Recent Activity")}
            </h3>
            <Link href="/logs" className="shrink-0 text-sm text-accent hover:underline">
              {t("See activity")}
            </Link>
          </div>
          {stats.recentLogs.length === 0 && (
            <p className="py-8 text-center text-sm text-muted">{t("No activity in this period.")}</p>
          )}
          <ul>
            {stats.recentLogs.map((log) => (
              <li
                key={log.id}
                className="flex items-center justify-between gap-3 border-b border-border py-2.5 last:border-0"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">
                    @{log.commenterName ?? "unknown"}
                  </p>
                  <p className="truncate text-xs text-muted">
                    {`@${log.socialAccount.username} · `}
                    {log.commentText}
                  </p>
                </div>
                <StatusBadge status={log.status} />
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
