"use client";

/**
 * Instagram results on the home page: totals for the posts published in the
 * chosen dates, follower trend and a per-post table. Instagram reports each post
 * as one running total, so these are not numbers gained during those dates. It loads on its own: the server answers from saved data,
 * but the first load waits for Instagram, which can take seconds. Views, reach, saved and shares need the insights
 * permission; likes and comments are always available.
 */

import Link from "next/link";
import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import type { Locale } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import RefreshStatus from "@/components/refresh-status";
import StatCard from "@/components/stat-card";
import { fetchApi, peekApi } from "@/lib/api-cache";
import type {
  OverviewPost,
  OverviewResponse,
} from "@/app/api/instagram/overview/route";

// The chart library is most of this section's JavaScript; the numbers go first.
const FollowerChart = dynamic(() => import("@/components/follower-chart"), {
  loading: () => <div className="panel rounded h-80" />,
});

type OverviewPayload = {
  success: boolean;
  data?: OverviewResponse;
  error?: string;
  /** Nothing saved yet; the first load is still running. */
  pending?: boolean;
};

// While the server is refreshing its saved data.
const READ_AGAIN_MS = 3_000;

const POSTS_SHOWN = 5;

const LINK_BUTTON =
  "rounded border border-border px-3 py-1.5 text-sm text-muted hover:text-foreground";

function overviewUrl(accountId: string, query: Record<string, string>) {
  const params = new URLSearchParams(query);
  if (accountId !== "all") params.set("instagramAccountId", accountId);
  return `/api/instagram/overview?${params}`;
}

function formatNumber(n: number | null, locale: Locale): string {
  if (n === null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString(locale);
}

export default function InstagramResults({
  accountId,
  query,
  period,
  onShowAll,
}: {
  accountId: string;
  /** The chosen days, as the API takes them. */
  query: Record<string, string>;
  /** The same days to read. Null for all time. */
  period: string | null;
  onShowAll: () => void;
}) {
  const { t } = useI18n();
  // Bumped to read the saved data again.
  const [reads, setReads] = useState(0);
  const [loaded, setLoaded] = useState<{
    url: string;
    payload: OverviewPayload;
  } | null>(null);
  const url = overviewUrl(accountId, query);

  useEffect(() => {
    let current = true;
    let timer: number | undefined;
    fetchApi<OverviewPayload>(url)
      // A failed re-read is no reason to take away what is on screen.
      .catch(() => peekApi<OverviewPayload>(url) ?? { success: false })
      .then((payload: OverviewPayload) => {
        if (!current) return;
        setLoaded({ url, payload });
        if (payload.pending || payload.data?.freshness.refreshing)
          timer = window.setTimeout(() => setReads((n) => n + 1), READ_AGAIN_MS);
      });
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [url, reads]);

  async function handleRefresh() {
    await fetchApi(`${url}&refresh=1`).catch(() => null);
    setReads((n) => n + 1);
  }

  const payload =
    loaded?.url === url ? loaded.payload : peekApi<OverviewPayload>(url);
  const data = payload?.success ? payload.data : undefined;
  const loading = !payload || payload.pending;

  return (
    <section aria-labelledby="instagram-results" className="space-y-4">
      <div>
        <h2
          id="instagram-results"
          className="truncate text-base font-semibold text-foreground"
        >
          Instagram
          {data && (
            <span className="ml-2 text-sm font-normal text-muted">
              @{data.account.username}
            </span>
          )}
        </h2>
        <p className="mt-1 text-sm text-muted">
          {period
            ? t("Posts published {period}. Each number is the post's total so far, not what it gained in these dates.", { period })
            : t("All published posts. Each number is the post's total so far.")}
        </p>
      </div>

      {data && (
        <RefreshStatus freshness={data.freshness} onRefresh={handleRefresh} />
      )}

      {loading && (
        <div role="status" className="space-y-4">
          <p className="text-sm text-muted">
            {t("Loading from Instagram. The first time can take a little while.")}
          </p>
          <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
            {[...Array(4)].map((_, i) => (
              <div key={i} className="panel h-[5.75rem] rounded" />
            ))}
          </div>
          <div className="panel h-48 rounded" />
        </div>
      )}

      {!loading && !data && (
        <div role="alert" className="panel rounded p-6 text-center">
          <p className="text-sm text-foreground">
            {t("Could not load Instagram results.")}
          </p>
          {payload.error && (
            <p className="mt-1 text-sm text-muted">{payload.error}</p>
          )}
          <div className="mt-4 flex justify-center gap-2">
            <button
              type="button"
              onClick={() => {
                setLoaded(null);
                void handleRefresh();
              }}
              className={LINK_BUTTON}
            >
              {t("Try again")}
            </button>
            <Link href="/settings" className={LINK_BUTTON}>
              {t("Settings")}
            </Link>
          </div>
        </div>
      )}

      {data && (
        <Results
          key={url}
          data={data}
          onShowAll={period ? onShowAll : undefined}
        />
      )}
    </section>
  );
}

/** Says so when posts from the chosen dates are missing. */
function CoverageNote({ data }: { data: OverviewResponse }) {
  const { t, locale } = useI18n();
  const { coverage, loaded } = data;
  if (coverage === "complete" || !loaded.oldest) return null;
  const count = loaded.posts.toLocaleString(locale);
  return (
    <p role="status" className="panel rounded p-4 text-sm text-foreground">
      {coverage === "loading"
        ? t("Loading older posts. Until then only the latest {count} posts are counted.", { count })
        : t("Only the latest {count} posts could be loaded, back to {date}. Older posts are missing from these numbers.", {
            count,
            date: new Date(loaded.oldest).toLocaleDateString(locale, {
              dateStyle: "medium",
            }),
          })}
    </p>
  );
}

function Results({
  data,
  onShowAll,
}: {
  data: OverviewResponse;
  onShowAll?: () => void;
}) {
  const { t, label, locale } = useI18n();
  const { totals, posts, insightsAvailable, followers, followerHistory } = data;
  // No posts because none could be read is unknown, not zero.
  const unknown = posts.length === 0 && data.coverage !== "complete";
  const basic = (n: number) => formatNumber(unknown ? null : n, locale);
  // Without the permission these totals are a sum of nothing, not a zero.
  const insight = (n: number | null) =>
    formatNumber(insightsAvailable && !unknown ? n : null, locale);

  return (
    <>
      <CoverageNote data={data} />

      {/* Zernio accounts have no permission to grant; their note is below. */}
      {!insightsAvailable && posts.length > 0 && data.provider !== "ZERNIO" && (
        <div className="panel rounded p-4 text-sm">
          <p className="text-foreground">
            {t("Views, reach, saved and shares need the insights permission.")}
          </p>
          <a
            href="/api/instagram/connect?publishing=1"
            className="mt-2 inline-block text-accent hover:underline"
          >
            {t("Reconnect Instagram")}
          </a>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatCard label={t("Views")} value={insight(totals.views)} />
        <StatCard label={t("Reach")} value={insight(totals.reach)} />
        <StatCard label={t("Likes")} value={basic(totals.likes)} />
        <StatCard label={t("Comments")} value={basic(totals.comments)} />
      </div>

      {(followers !== null || followerHistory.length > 0) && (
        <FollowerChart data={followerHistory} followers={followers} />
      )}

      <PostTable data={data} onShowAll={onShowAll} />

      {data.limitations?.map((note) => (
        <p key={note} className="text-xs text-muted">
          {label(note)}
        </p>
      ))}
    </>
  );
}

const METRICS = [
  ["views", "Views"],
  ["reach", "Reach"],
  ["likes", "Likes"],
  ["comments", "Comments"],
  ["saved", "Saved"],
  ["shares", "Shares"],
] as const;

function PostTable({
  data,
  onShowAll,
}: {
  data: OverviewResponse;
  onShowAll?: () => void;
}) {
  const { t, locale } = useI18n();
  const [showAll, setShowAll] = useState(false);
  const { posts, totals, insightsAvailable } = data;
  const shown = showAll ? posts : posts.slice(0, POSTS_SHOWN);

  function title(post: OverviewPost) {
    return post.caption || t("{type} post", { type: post.mediaType });
  }

  return (
    <div className="panel rounded p-4 sm:p-6">
      <h3 className="mb-4 text-sm font-semibold text-foreground">
        {t("Posts")}
        <span className="ml-2 font-normal text-muted">
          {totals.posts.toLocaleString(locale)}
        </span>
      </h3>
      {posts.length === 0 ? (
        <div className="py-8 text-center text-sm text-muted">
          <p>
            {data.coverage !== "complete"
              ? t("Posts from these dates are not available.")
              : onShowAll
                ? t("No posts were published in these dates.")
                : t("No posts found")}
          </p>
          {onShowAll && (
            <button
              type="button"
              onClick={onShowAll}
              className={`mt-4 ${LINK_BUTTON}`}
            >
              {t("Show all time")}
            </button>
          )}
        </div>
      ) : (
        <>
          {/* Eight columns can't compress into a phone; let the table keep its
              natural width and scroll inside the panel instead. */}
          <div
            role="region"
            aria-label={t("Posts")}
            tabIndex={0}
            className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0"
          >
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted">
                  <th className="py-2 pr-4 font-medium">{t("Post")}</th>
                  {METRICS.map(([key, name]) => (
                    <th key={key} className="px-3 py-2 text-right font-medium">
                      {t(name)}
                    </th>
                  ))}
                  <th className="py-2 pl-3 text-right font-medium">
                    {t("Date")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((post) => (
                  <tr
                    key={post.id}
                    className="border-b border-border last:border-0"
                  >
                    <td className="max-w-36 py-3 pr-4 sm:max-w-xs">
                      {post.permalink ? (
                        <a
                          href={post.permalink}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block truncate text-foreground hover:text-accent"
                        >
                          {title(post)}
                        </a>
                      ) : (
                        <span className="block truncate text-foreground">
                          {title(post)}
                        </span>
                      )}
                    </td>
                    {METRICS.map(([key]) => (
                      <td key={key} className="px-3 py-3 text-right text-muted">
                        {formatNumber(post[key], locale)}
                      </td>
                    ))}
                    <td className="whitespace-nowrap py-3 pl-3 text-right text-muted">
                      {new Date(post.timestamp).toLocaleDateString(locale, {
                        month: "short",
                        day: "numeric",
                        // All time can reach back years.
                        ...(post.timestamp.slice(0, 4) ===
                        posts[0].timestamp.slice(0, 4)
                          ? {}
                          : { year: "numeric" }),
                      })}
                    </td>
                  </tr>
                ))}
              </tbody>
              {/* Totals cover every post, so they only add up with all shown. */}
              {shown.length === posts.length && (
                <tfoot>
                  <tr className="border-t border-border font-medium text-foreground">
                    <th scope="row" className="py-3 pr-4 text-left font-medium">
                      {t("Total")}
                    </th>
                    {METRICS.map(([key]) => (
                      <td key={key} className="px-3 py-3 text-right">
                        {formatNumber(
                          insightsAvailable ||
                            key === "likes" ||
                            key === "comments"
                            ? totals[key]
                            : null,
                          locale
                        )}
                      </td>
                    ))}
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
          {posts.length > POSTS_SHOWN && (
            <button
              type="button"
              aria-expanded={showAll}
              onClick={() => setShowAll((value) => !value)}
              className="mt-3 text-sm text-accent hover:underline"
            >
              {showAll
                ? t("Show fewer")
                : t("Show all {count} posts", { count: posts.length })}
            </button>
          )}
        </>
      )}
    </div>
  );
}
