import type { SocialAccount } from "@/app/generated/prisma/client";
import type {
  OverviewPost,
  OverviewResponse,
} from "@/app/api/instagram/overview/route";
import {
  getAllUserMedia,
  getMediaInsights,
  MetaApiError,
  PermissionError,
  RateLimitError,
  TokenExpiredError,
  type InstagramContext,
  type InstagramMedia,
} from "@/lib/instagram/provider";
import { ensureFollowerHistory } from "@/lib/reports/follower-history";

/** Safety ceiling for "all time". */
export const MAX_POSTS = 500;
/** Zernio only ever lists the latest 25 posts. */
const ZERNIO_POSTS = 25;
/** How many insight requests to run at once. */
const INSIGHTS_CONCURRENCY = 8;

export interface OverviewSnapshot {
  posts: OverviewPost[];
  insightsAvailable: boolean;
  followers: number | null;
}

/**
 * The saved range that covers a request. A few fixed sizes, so any `count` in
 * the URL can be answered without a saved copy (and a refresh) of its own.
 */
export function overviewKey(
  provider: "META" | "ZERNIO",
  requested: "all" | number
) {
  if (provider === "ZERNIO") return String(ZERNIO_POSTS);
  const wanted = requested === "all" ? MAX_POSTS : requested;
  return String([25, 50, 100].find((size) => size >= wanted) ?? MAX_POSTS);
}

/** Map over items with a bounded number of in-flight async operations. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return results;
}

function isVideoLike(media: InstagramMedia): boolean {
  return media.media_product_type === "REELS" || media.media_type === "VIDEO";
}

/** Failures that say nothing about whether the post has insights. */
function isPassing(error: unknown) {
  return !(error instanceof MetaApiError) || error.code >= 500;
}

export async function fetchOverview({
  context,
  account,
  max,
  previous,
}: {
  context: InstagramContext;
  account: SocialAccount;
  max: number;
  previous: OverviewSnapshot | null;
}): Promise<OverviewSnapshot> {
  const media = await getAllUserMedia({ context, max });
  const saved = new Map(previous?.posts.map((p) => [p.id, p]));

  // Likes and comments come free with basic media fields. Views / reach /
  // saved / shares require the insights permission, so fetch them per media
  // (bounded concurrency) and degrade gracefully if the token was granted
  // before that scope.
  let insightsAvailable = false;
  let permissionDenied = false;

  const fetchInsight = async (m: InstagramMedia) => {
    const metrics = isVideoLike(m)
      ? ["views", "reach", "saved", "shares", "total_interactions"]
      : ["reach", "saved", "shares", "total_interactions"];
    try {
      const data = await getMediaInsights({ context, mediaId: m.id, metrics });
      insightsAvailable = true;
      return data;
    } catch (error) {
      // With complete numbers saved, keep those rather than replace them with
      // blanks because a limit was hit halfway or the session just ended.
      if (
        previous &&
        (error instanceof RateLimitError || error instanceof TokenExpiredError)
      )
        throw error;
      if (error instanceof PermissionError) permissionDenied = true;
      const old = isPassing(error) ? saved.get(m.id) : undefined;
      if (!old) return null;
      if (previous?.insightsAvailable) insightsAvailable = true;
      return {
        views: old.views ?? undefined,
        reach: old.reach ?? undefined,
        saved: old.saved ?? undefined,
        shares: old.shares ?? undefined,
      };
    }
  };

  let insights: Awaited<ReturnType<typeof fetchInsight>>[];
  if (context.provider === "ZERNIO" && media.length > 1) {
    // Probe one post first: without the Zernio Analytics add-on every
    // per-post insights request fails, so avoid fanning out 25 wasted calls.
    const first = await fetchInsight(media[0]);
    insights = first
      ? [
          first,
          ...(await mapWithConcurrency(
            media.slice(1),
            INSIGHTS_CONCURRENCY,
            fetchInsight
          )),
        ]
      : media.map(() => null);
  } else {
    insights = await mapWithConcurrency(
      media,
      INSIGHTS_CONCURRENCY,
      fetchInsight
    );
  }

  const posts = media.map((m, i): OverviewPost => {
    const ins = insights[i];
    return {
      id: m.id,
      caption: m.caption?.trim().slice(0, 120) ?? null,
      permalink: m.permalink ?? null,
      thumbnailUrl: m.thumbnail_url ?? m.media_url ?? null,
      mediaType: m.media_product_type ?? m.media_type,
      timestamp: m.timestamp,
      views: ins?.views ?? null,
      reach: ins?.reach ?? null,
      likes: m.like_count ?? 0,
      comments: m.comments_count ?? 0,
      saved: ins?.saved ?? null,
      shares: ins?.shares ?? null,
    };
  });

  // A failure here must not take down the rest of the overview.
  let followers = previous?.followers ?? null;
  try {
    followers = await ensureFollowerHistory(
      { id: account.id, instagramId: account.platformUserId },
      context
    );
  } catch (err) {
    console.warn(
      "[Instagram Overview] Follower history unavailable:",
      err instanceof Error ? err.message : err
    );
  }

  return {
    posts,
    insightsAvailable: insightsAvailable && !permissionDenied,
    followers,
  };
}

export function sumPosts(posts: OverviewPost[]): OverviewResponse["totals"] {
  const totals = {
    posts: posts.length,
    views: 0,
    reach: 0,
    likes: 0,
    comments: 0,
    saved: 0,
    shares: 0,
    interactions: 0,
  };
  for (const p of posts) {
    totals.views += p.views ?? 0;
    totals.reach += p.reach ?? 0;
    totals.likes += p.likes;
    totals.comments += p.comments;
    totals.saved += p.saved ?? 0;
    totals.shares += p.shares ?? 0;
    totals.interactions +=
      p.likes + p.comments + (p.saved ?? 0) + (p.shares ?? 0);
  }
  return totals;
}
