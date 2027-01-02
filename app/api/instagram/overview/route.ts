import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import { readPeriod } from "@/lib/date-range";
import type { Freshness } from "@/lib/provider-data/freshness";
import {
  loadOverview,
  postsWithin,
  sumPosts,
  type Coverage,
} from "@/lib/provider-data/overview";
import {
  getFollowerHistory,
  type FollowerHistoryPoint,
} from "@/lib/reports/follower-history";

const ALL_HISTORY_DAYS = 20 * 366;

export interface OverviewPost {
  id: string;
  caption: string | null;
  permalink: string | null;
  thumbnailUrl: string | null;
  mediaType: string;
  timestamp: string;
  views: number | null;
  reach: number | null;
  likes: number;
  comments: number;
  saved: number | null;
  shares: number | null;
}

export interface OverviewResponse {
  account: { id: string; username: string };
  accounts: Array<{ id: string; username: string; platformUserId: string }>;
  /** Whether every post published in the period is included. */
  coverage: Coverage;
  /** What was read from the provider, to explain an incomplete period. */
  loaded: { posts: number; oldest: string | null };
  insightsAvailable: boolean;
  /** Current follower total, or null if Instagram did not return it. */
  followers: number | null;
  /**
   * Follower total per day in the period, ascending. Limited to what has been
   * snapshotted plus any insights backfill.
   */
  followerHistory: FollowerHistoryPoint[];
  /**
   * Sums over `posts`, each counted in full since it was published. These are
   * not the numbers gained during the period.
   */
  totals: {
    posts: number;
    views: number | null;
    reach: number | null;
    likes: number;
    comments: number;
    saved: number | null;
    shares: number | null;
  };
  posts: OverviewPost[];
  provider?: "META" | "ZERNIO";
  limitations?: string[];
  freshness: Freshness;
}

export async function GET(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const period = readPeriod(request.nextUrl.searchParams);
  if (!period) {
    return NextResponse.json(
      { success: false, error: "Invalid date range" },
      { status: 400 }
    );
  }

  const requestedAccountId =
    request.nextUrl.searchParams.get("instagramAccountId") ??
    request.nextUrl.searchParams.get("socialAccountId");
  const account = await getWorkspaceInstagramAccount(
    workspaceId,
    requestedAccountId
  );

  if (!account) {
    return NextResponse.json(
      {
        success: false,
        error:
          "Instagram account not connected. Please connect your account first.",
      },
      { status: 400 }
    );
  }

  const accounts = await prisma.socialAccount.findMany({
    where: { workspaceId, platform: "INSTAGRAM" },
    orderBy: { connectedAt: "desc" },
    select: { id: true, username: true, platformUserId: true },
  });

  const { saved, coverage } = await loadOverview(account, period.start, {
    force: request.nextUrl.searchParams.get("refresh") === "1",
  });

  if (saved.status !== "ready") {
    const pending = saved.status === "pending";
    return NextResponse.json(
      {
        success: false,
        pending,
        error: saved.message,
        account: { id: account.id, username: account.username },
        accounts,
      },
      {
        status: pending
          ? 202
          : saved.code === "EXPIRED"
            ? 401
            : saved.code === "RATE_LIMITED"
              ? 503
              : 500,
      }
    );
  }

  const loaded = saved.data.posts;
  const posts = postsWithin(loaded, period.start, period.end);
  const { from, to } = period.days;
  // Follower days are UTC days, so a day either side of the viewer's may count.
  const historyDays = from
    ? Math.ceil((Date.now() - Date.parse(from)) / 86_400_000)
    : ALL_HISTORY_DAYS;
  const history = await getFollowerHistory(account.id, historyDays);
  const data: OverviewResponse = {
    account: { id: account.id, username: account.username },
    accounts,
    provider: account.provider,
    limitations:
      account.provider === "ZERNIO"
        ? [
            "Insights and follower history require the Zernio Analytics add-on and reflect its last sync. Missing metrics remain unavailable.",
          ]
        : [],
    coverage,
    loaded: {
      posts: loaded.length,
      oldest: loaded.at(-1)?.timestamp ?? null,
    },
    insightsAvailable: saved.data.insightsAvailable,
    followers: saved.data.followers,
    followerHistory: history.filter(
      ({ date }) => (!from || date >= from) && date <= to
    ),
    // Followers is a point-in-time figure and deliberately not part of
    // `totals`, which sums over the posts in the period.
    totals: sumPosts(posts),
    posts,
    freshness: saved.freshness,
  };
  return NextResponse.json({ success: true, data });
}
