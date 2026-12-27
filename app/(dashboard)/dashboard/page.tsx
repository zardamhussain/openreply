"use client";

/**
 * Home Page
 *
 * This month's campaign numbers and recent activity, then results from
 * Instagram. The two load separately: the first comes from our own database,
 * the second waits for Instagram.
 */

import Link from "next/link";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect, useState } from "react";
import AccountSelect, { type AccountOption } from "@/components/account-select";
import InstagramResults from "@/components/instagram-results";
import { fetchApi, peekApi } from "@/lib/api-cache";
import StatCard from "@/components/stat-card";
import StatusBadge from "@/components/status-badge";

interface DashboardStats {
  userName: string | null;
  contactsCount: number;
  activeAutomations: number;
  dmsSentMonth: number;
  dmsSkippedMonth: number;
  dmsFailedMonth: number;
  clicksThisMonth: number;
  ctrThisMonth: number;
  socialAccounts: AccountOption[];
  dailyDMs: { date: string; count: number }[];
  recentLogs: Array<{
    id: string;
    commenterName: string | null;
    commentText: string;
    status: string;
    socialAccount?: { username: string };
  }>;
}

type StatsResponse = { success: boolean; data: DashboardStats };

const RECENT_SHOWN = 5;

function statsUrl(accountId: string) {
  return accountId === "all"
    ? "/api/dashboard/stats"
    : `/api/dashboard/stats?socialAccountId=${encodeURIComponent(accountId)}`;
}

export default function HomePage() {
  const { t, locale } = useI18n();
  const [accountId, setAccountId] = useState("all");
  const url = statsUrl(accountId);
  // `stats` is null when the request for `url` failed.
  const [loaded, setLoaded] = useState<{
    url: string;
    stats: DashboardStats | null;
  } | null>(null);
  // Greeting and account list, which stay while another account loads.
  const [known, setKnown] = useState<DashboardStats | null>(
    () => peekApi<StatsResponse>(statsUrl("all"))?.data ?? null
  );

  useEffect(() => {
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

  const stats =
    loaded?.url === url ? loaded.stats : peekApi<StatsResponse>(url)?.data;
  const accounts = known?.socialAccounts ?? [];
  // Until the accounts are known, assume Instagram so its data starts loading.
  const showInstagram =
    !known ||
    accounts.some(
      (account) =>
        account.platform === "INSTAGRAM" &&
        (accountId === "all" || account.id === accountId)
    );

  return (
    <div className="space-y-8">
      <div className="flex min-h-9 flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        {known && (
          <div className="min-w-0">
            <h2 className="truncate text-xl font-semibold text-foreground sm:text-2xl">
              {t("Hello, {name}!", { name: known.userName ?? t("there") })}
            </h2>
            {stats && (
              <p className="mt-1 text-sm text-muted">
                {t(stats.contactsCount === 1 ? "{count} contact" : "{count} contacts", { count: stats.contactsCount.toLocaleString(locale) })}
              </p>
            )}
          </div>
        )}
        {accounts.length > 1 && (
          <AccountSelect
            accounts={accounts}
            value={accountId}
            onChange={setAccountId}
          />
        )}
      </div>

      {known && accounts.length === 0 && (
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
      {stats && <CampaignNumbers stats={stats} />}

      {showInstagram && <InstagramResults accountId={accountId} />}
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

function CampaignNumbers({ stats }: { stats: DashboardStats }) {
  const { t, label, locale } = useI18n();
  const maxDM = Math.max(...stats.dailyDMs.map((day) => day.count), 1);

  return (
    <section aria-labelledby="this-month" className="space-y-4">
      <h2 id="this-month" className="text-base font-semibold text-foreground">
        {t("This month")}
      </h2>
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatCard
          label={t("Messages Sent")}
          value={stats.dmsSentMonth.toLocaleString(locale)}
          note={t("{count} skipped", { count: stats.dmsSkippedMonth.toLocaleString(locale) })}
        />
        <StatCard
          label={t("Failed")}
          value={stats.dmsFailedMonth.toLocaleString(locale)}
        />
        <StatCard
          label={t("Clicks")}
          value={stats.clicksThisMonth.toLocaleString(locale)}
          note={`${stats.ctrThisMonth}${t("% CTR")}`}
        />
        <StatCard
          label={t("Active Campaigns")}
          value={stats.activeAutomations.toLocaleString(locale)}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="panel flex flex-col rounded p-4 sm:p-6">
          <h3 className="mb-6 text-sm font-semibold text-foreground">
            {t("DMs — Last 7 Days")}
          </h3>
          <div className="flex min-h-40 flex-1 items-stretch gap-1.5 sm:gap-2">
            {stats.dailyDMs.map((day) => (
              <div key={day.date} className="flex min-w-0 flex-1 flex-col items-center gap-2">
                <span className="text-xs font-medium text-muted">
                  {day.count.toLocaleString(locale)}
                </span>
                {/* The bar is positioned in a wrapper that fills the column's
                    free space, which a percentage height can refer to. */}
                <div className="relative w-full flex-1">
                  <div
                    className="absolute inset-x-0 bottom-0 min-h-[4px] rounded-sm bg-accent"
                    style={{ height: `${Math.max((day.count / maxDM) * 100, 4)}%` }}
                  />
                </div>
                {/* Seven labels share a phone's width, so they must not wrap. */}
                <span className="w-full truncate text-center text-[10px] text-muted">
                  {label(day.date)}
                </span>
              </div>
            ))}
          </div>
        </div>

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
            <p className="py-8 text-center text-sm text-muted">{t("No activity yet")}</p>
          )}
          <ul>
            {stats.recentLogs.slice(0, RECENT_SHOWN).map((log) => (
              <li
                key={log.id}
                className="flex items-center justify-between gap-3 border-b border-border py-2.5 last:border-0"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">
                    @{log.commenterName ?? "unknown"}
                  </p>
                  <p className="truncate text-xs text-muted">
                    {log.socialAccount ? `@${log.socialAccount.username} · ` : ""}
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
