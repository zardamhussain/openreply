import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import type { Freshness } from "@/lib/provider-data/freshness";
import {
  MAX_POSTS,
  overviewKey,
  sumPosts,
  type OverviewSnapshot,
} from "@/lib/provider-data/overview";
import { loadSaved } from "@/lib/provider-data/view";
import {
  getFollowerHistory,
  type FollowerHistoryPoint,
} from "@/lib/reports/follower-history";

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
  requestedCount: "all" | number;
  truncated: boolean;
  insightsAvailable: boolean;
  /** Current follower total, or null if Instagram did not return it. */
  followers: number | null;
  /**
   * Follower total per day, ascending. Independent of the selected post range —
   * limited to what has been snapshotted plus any 30-day insights backfill.
   */
  followerHistory: FollowerHistoryPoint[];
  totals: {
    posts: number;
    views: number;
    reach: number;
    likes: number;
    comments: number;
    saved: number;
    shares: number;
    interactions: number;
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

  // `count` is either "all" or a positive integer (last N posts).
  const countParam = request.nextUrl.searchParams.get("count");
  const parsedCount = countParam ? Number.parseInt(countParam, 10) : NaN;
  const requestedCount: "all" | number =
    countParam === "all"
      ? "all"
      : Number.isFinite(parsedCount)
        ? Math.max(parsedCount, 1)
        : 50;

  const saved = await loadSaved<OverviewSnapshot>(
    {
      workspaceId,
      socialAccountId: account.id,
      kind: "overview",
      key: overviewKey(account.provider, requestedCount),
    },
    account.updatedAt,
    { force: request.nextUrl.searchParams.get("refresh") === "1" }
  );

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

  const target = requestedCount === "all" ? MAX_POSTS : requestedCount;
  const posts = saved.data.posts.slice(0, target);
  const isZernio = account.provider === "ZERNIO";
  const data: OverviewResponse = {
    account: { id: account.id, username: account.username },
    accounts,
    requestedCount,
    provider: account.provider,
    limitations: isZernio
      ? [
          "Post reporting covers the 25 most recent Instagram posts.",
          "Insights and follower history require the Zernio Analytics add-on and reflect its last sync. Missing metrics remain unavailable.",
        ]
      : [],
    truncated: posts.length >= MAX_POSTS || (isZernio && posts.length >= 25),
    insightsAvailable: saved.data.insightsAvailable,
    followers: saved.data.followers,
    followerHistory: await getFollowerHistory(account.id),
    // Followers is a point-in-time figure and deliberately not part of
    // `totals`, which sums over the selected posts.
    totals: sumPosts(posts),
    posts,
    freshness: saved.freshness,
  };
  return NextResponse.json({ success: true, data });
}
