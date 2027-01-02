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
import { describeFreshness, type Freshness } from "./freshness";
import { readSnapshot } from "./store";
import { loadSaved, type SavedView } from "./view";

/**
 * How many of the newest posts a saved copy may hold, smallest first. Most
 * ranges fit in the first, which keeps the number of insight requests low.
 * Zernio only ever lists the latest 25 posts.
 */
const SIZES = { META: [50, 100, 500], ZERNIO: [25] } as const;
/** How many insight requests to run at once. */
const INSIGHTS_CONCURRENCY = 8;

export interface OverviewSnapshot {
  posts: OverviewPost[];
  insightsAvailable: boolean;
  followers: number | null;
}

/** Whether the newest `size` posts include every post since `start`. */
export function coversSince(
  posts: Pick<OverviewPost, "timestamp">[],
  size: number,
  start: Date | null
) {
  // Fewer than asked for: that is the whole account.
  if (posts.length < size) return true;
  // The last one listed, not the smallest date: a pinned post may come first.
  const oldest = posts[posts.length - 1];
  return start !== null && Date.parse(oldest.timestamp) < start.getTime();
}

export type Coverage =
  /** Every post in the range is there. */
  | "complete"
  /** Older posts are being fetched. */
  | "loading"
  /** Older posts exist, or may exist, that could not be read. */
  | "partial";

/**
 * The smallest saved copy that reaches back to `start`. Only a range that goes
 * further back than what is saved makes a provider request for more posts, and
 * what is already there is answered with meanwhile.
 */
export async function loadOverview(
  account: Pick<SocialAccount, "id" | "workspaceId" | "provider" | "updatedAt">,
  start: Date | null,
  { force = false, waitMs = 15_000 } = {}
): Promise<{ saved: SavedView<OverviewSnapshot>; coverage: Coverage }> {
  const sizes = SIZES[account.provider];
  const deadline = Date.now() + waitMs;
  let shorter: { data: OverviewSnapshot; freshness: Freshness } | null = null;

  for (const [i, size] of sizes.entries()) {
    const isLargest = i === sizes.length - 1;
    // All time needs either the whole account or as much as there can be.
    if (shorter && start === null && !isLargest) continue;
    const ref = {
      workspaceId: account.workspaceId,
      socialAccountId: account.id,
      kind: "overview" as const,
      key: String(size),
    };
    const row = await readSnapshot(ref);
    const posts = (row?.data as OverviewSnapshot | null | undefined)?.posts;
    if (posts && !isLargest && !coversSince(posts, size, start)) {
      // Too short, and newer posts can only make it shorter: no refresh.
      shorter = {
        data: row!.data as unknown as OverviewSnapshot,
        freshness: describeFreshness(row, "overview", account.updatedAt),
      };
      continue;
    }

    const saved: SavedView<OverviewSnapshot> = await loadSaved(ref, account.updatedAt, {
      force,
      waitMs: shorter ? 0 : Math.max(deadline - Date.now(), 0),
    });
    if (saved.status === "ready") {
      if (coversSince(saved.data.posts, size, start))
        return { saved, coverage: "complete" };
      if (isLargest) return { saved, coverage: "partial" };
      shorter = saved;
      continue;
    }
    if (!shorter) return { saved, coverage: "partial" };
    const loading = saved.status === "pending";
    return {
      saved: {
        status: "ready",
        data: shorter.data,
        freshness: {
          ...shorter.freshness,
          refreshing: loading,
          error: loading ? null : { code: saved.code, message: saved.message },
        },
      },
      coverage: loading ? "loading" : "partial",
    };
  }
  throw new Error("No saved copy sizes for this provider");
}

/** Posts published from `start` up to, but not including, `end`. */
export function postsWithin(
  posts: OverviewPost[],
  start: Date | null,
  end: Date
) {
  return posts.filter((post) => {
    const published = Date.parse(post.timestamp);
    return (!start || published >= start.getTime()) && published < end.getTime();
  });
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

/** Views, reach, saved and shares are null when no post has that number. */
export function sumPosts(posts: OverviewPost[]): OverviewResponse["totals"] {
  const sum = (key: "views" | "reach" | "saved" | "shares") => {
    const known = posts.flatMap((post) => post[key] ?? []);
    return posts.length && !known.length
      ? null
      : known.reduce((total, value) => total + value, 0);
  };
  return {
    posts: posts.length,
    views: sum("views"),
    reach: sum("reach"),
    likes: posts.reduce((total, post) => total + post.likes, 0),
    comments: posts.reduce((total, post) => total + post.comments, 0),
    saved: sum("saved"),
    shares: sum("shares"),
  };
}
