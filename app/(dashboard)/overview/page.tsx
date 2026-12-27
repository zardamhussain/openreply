"use client";

/**
 * Instagram Overview Page
 *
 * Aggregate reach/engagement across your recent posts, plus a per-post table.
 * Views / reach / saved / shares come from Instagram media insights (requires
 * the insights permission); likes and comments are always available.
 */

import type { Locale } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect, useState } from "react";
import AccountSelect from "@/components/account-select";
import RefreshStatus from "@/components/refresh-status";
import StatCard from "@/components/stat-card";
import dynamic from "next/dynamic";
import { fetchApi, peekApi } from "@/lib/api-cache";
import type { OverviewResponse } from "@/app/api/instagram/overview/route";

// The chart library is most of this page's JavaScript; the numbers go first.
const FollowerChart = dynamic(() => import("@/components/follower-chart"), {
  loading: () => <div className="panel rounded h-80" />,
});

type OverviewPayload = {
  success: boolean;
  data: OverviewResponse;
  error?: string;
  /** Nothing saved yet; the first load is still running. */
  pending?: boolean;
  accounts?: OverviewResponse["accounts"];
};

const READ_AGAIN_MS = 3_000;

function overviewUrl(accountId: string, count: string) {
  const params = new URLSearchParams();
  if (accountId !== "all") params.set("instagramAccountId", accountId);
  params.set("count", count);
  return `/api/instagram/overview?${params}`;
}

function formatNumber(n: number | null, locale: Locale): string {
  if (n === null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString(locale);
}

function formatDate(iso: string, locale: Locale): string {
  const d = new Date(iso);
  return d.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

const COUNT_OPTIONS = [
  { value: "25", label: "Last 25" },
  { value: "50", label: "Last 50" },
  { value: "100", label: "Last 100" },
  { value: "all", label: "All time" },
] as const;

export default function OverviewPage() {
  const { t, locale } = useI18n();
  const [data, setData] = useState<OverviewResponse | null>(
    () => peekApi<OverviewPayload>(overviewUrl("all", "50"))?.data ?? null
  );
  const [fallbackAccounts, setFallbackAccounts] = useState<
    OverviewResponse["accounts"]
  >([]);
  const [loading, setLoading] = useState(data === null);
  const [error, setError] = useState<string | null>(null);
  const [selectedAccountId, setSelectedAccountId] = useState("all");
  const [count, setCount] = useState("50");
  // Bumped to read the saved data again while a refresh is running.
  const [reads, setReads] = useState(0);

  useEffect(() => {
    // The first load can take a while; ignore it once something else is chosen.
    let current = true;
    let timer: number | undefined;
    const readAgain = () => {
      timer = window.setTimeout(() => setReads((n) => n + 1), READ_AGAIN_MS);
    };
    fetchApi<OverviewPayload>(overviewUrl(selectedAccountId, count))
      .then((res) => {
        if (!current) return;
        if (res.pending) {
          readAgain();
          return;
        }
        setLoading(false);
        if (res.data?.freshness?.refreshing) readAgain();
        if (res.success) {
          setData(res.data);
          setFallbackAccounts(res.data.accounts ?? []);
          setError(null);
        } else {
          if (Array.isArray(res.accounts)) setFallbackAccounts(res.accounts);
          setError(res.error ?? "Failed to load overview");
        }
      })
      .catch(() => {
        if (!current) return;
        setLoading(false);
        // A failed re-read is no reason to take away what is on screen.
        if (!peekApi(overviewUrl(selectedAccountId, count)))
          setError("Failed to load overview");
      });
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [selectedAccountId, count, reads]);

  async function handleRefresh() {
    await fetchApi(`${overviewUrl(selectedAccountId, count)}&refresh=1`).catch(
      () => null
    );
    setReads((n) => n + 1);
  }

  function handleAccountChange(accountId: string) {
    setLoading(true);
    setSelectedAccountId(accountId);
  }

  function handleCountChange(next: string) {
    setLoading(true);
    setCount(next);
  }

  if (loading) {
    return (
      <div className="space-y-4">
        <p role="status" className="text-sm text-muted">
          {t("Loading from Instagram. The first time can take a little while.")}
        </p>
        <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3 sm:gap-4">
          {[...Array(6)].map((_, i) => (
            <div key={i} className="panel rounded p-4 h-24 sm:p-5">
              <div className="h-4 w-16 bg-surface-hover rounded" />
              <div className="mt-3 h-6 w-20 bg-surface-hover/60 rounded" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    const availableAccounts = data?.accounts ?? fallbackAccounts;
    return (
      <div className="space-y-6">
        {availableAccounts.length > 1 && (
          <div className="flex justify-end">
            <AccountSelect
              accounts={availableAccounts.map((a) => ({
                id: a.id,
                username: a.username,
                platformUserId: a.platformUserId,
              }))}
              value={selectedAccountId}
              onChange={handleAccountChange}
            />
          </div>
        )}
        <div className="panel rounded p-8 text-center">
          <p className="text-sm text-error">
            {error === "Failed to load overview" ? t("Failed to load overview") : error}
          </p>
          {error.includes("connect") && (
            <a
              href="/api/instagram/connect"
              className="mt-4 inline-block text-sm text-accent hover:underline"
            >
              {t("Connect Instagram")}
            </a>
          )}
        </div>
      </div>
    );
  }

  if (!data) return null;

  const { totals, posts, accounts, insightsAvailable, followers, followerHistory } =
    data;

  return (
    <div className="space-y-8">
      <RefreshStatus freshness={data.freshness} onRefresh={handleRefresh} />
      {data.limitations?.map(note => <p key={note} className="text-sm text-muted">{note}</p>)}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm text-muted">
            {data.provider !== "ZERNIO" && data.requestedCount === "all" ? t("All-time") : t("Recent")} —{" "}
            {t(totals.posts === 1 ? "{count} post" : "{count} posts", { count: totals.posts })} {t("from @")}
            {data.account.username}
            {data.truncated ? t(" (capped at {count})", { count: totals.posts }) : ""}
          </p>
          {followers !== null && (
            // Kept out of the tile row below: that row sums the selected posts,
            // whereas this is a current account-level total.
            <p className="mt-1 text-sm text-muted">
              {followers.toLocaleString(locale)} {t("followers")}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
          <label className="flex flex-col gap-2 text-sm">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted">
              {t("Range")}
            </span>
            <select
              value={count}
              onChange={(e) => handleCountChange(e.target.value)}
              className="border-0 bg-transparent py-2 pr-1 text-sm text-foreground outline-none"
            >
              {COUNT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {t(o.label)}
                </option>
              ))}
            </select>
          </label>
          {accounts.length > 1 && (
            <AccountSelect
              accounts={accounts.map((a) => ({
                id: a.id,
                username: a.username,
                platformUserId: a.platformUserId,
              }))}
              value={selectedAccountId}
              onChange={handleAccountChange}
            />
          )}
        </div>
      </div>

      {!insightsAvailable && (
        <div className="panel rounded p-4 border border-border">
          <p className="text-sm text-foreground">
            {t("Views, reach, saved and shares need the insights permission.")}
          </p>
          <p className="text-sm text-muted mt-1">
            {t("Reconnect your account to grant it — likes and comments are shown in the meantime.")}
          </p>
          <a
            href="/api/instagram/connect"
            className="mt-3 inline-block text-sm text-accent hover:underline"
          >
            {t("Reconnect Instagram")}
          </a>
        </div>
      )}

      {/* Aggregate totals */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 sm:gap-4">
        <StatCard label={t("Views")} value={formatNumber(totals.views, locale)} />
        <StatCard label={t("Reach")} value={formatNumber(totals.reach, locale)} />
        <StatCard label={t("Likes")} value={formatNumber(totals.likes, locale)} />
        <StatCard label={t("Comments")} value={formatNumber(totals.comments, locale)} />
        <StatCard label={t("Saved")} value={formatNumber(totals.saved, locale)} />
        <StatCard label={t("Shares")} value={formatNumber(totals.shares, locale)} />
      </div>

      {/* Follower trend — account-level, independent of the post range */}
      <FollowerChart data={followerHistory} followers={followers} />

      {/* Per-post table */}
      <div className="panel rounded p-4 sm:p-6">
        <h2 className="text-sm font-semibold text-foreground mb-4">{t("Posts")}</h2>
        {posts.length === 0 ? (
          <p className="text-sm text-muted py-8 text-center">{t("No posts found")}</p>
        ) : (
          // Eight metric columns can't compress into a phone; let the table keep
          // its natural width and scroll inside the panel instead.
          <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
            <table className="w-full min-w-[720px] text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-muted border-b border-border">
                  <th className="py-2 pr-4 font-medium">{t("Post")}</th>
                  <th className="py-2 px-3 font-medium text-right">{t("Views")}</th>
                  <th className="py-2 px-3 font-medium text-right">{t("Reach")}</th>
                  <th className="py-2 px-3 font-medium text-right">{t("Likes")}</th>
                  <th className="py-2 px-3 font-medium text-right">{t("Comments")}</th>
                  <th className="py-2 px-3 font-medium text-right">{t("Saved")}</th>
                  <th className="py-2 px-3 font-medium text-right">{t("Shares")}</th>
                  <th className="py-2 pl-3 font-medium text-right">{t("Date")}</th>
                </tr>
              </thead>
              <tbody>
                {posts.map((p) => (
                  <tr
                    key={p.id}
                    className="border-b border-border last:border-0"
                  >
                    <td className="py-3 pr-4 max-w-xs">
                      {p.permalink ? (
                        <a
                          href={p.permalink}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-foreground hover:text-accent truncate block"
                        >
                          {p.caption || t("{type} post", { type: p.mediaType })}
                        </a>
                      ) : (
                        <span className="text-foreground truncate block">
                          {p.caption || t("{type} post", { type: p.mediaType })}
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-3 text-right text-muted">
                      {formatNumber(p.views, locale)}
                    </td>
                    <td className="py-3 px-3 text-right text-muted">
                      {formatNumber(p.reach, locale)}
                    </td>
                    <td className="py-3 px-3 text-right text-muted">
                      {formatNumber(p.likes, locale)}
                    </td>
                    <td className="py-3 px-3 text-right text-muted">
                      {formatNumber(p.comments, locale)}
                    </td>
                    <td className="py-3 px-3 text-right text-muted">
                      {formatNumber(p.saved, locale)}
                    </td>
                    <td className="py-3 px-3 text-right text-muted">
                      {formatNumber(p.shares, locale)}
                    </td>
                    <td className="py-3 pl-3 text-right text-muted">
                      {formatDate(p.timestamp, locale)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
