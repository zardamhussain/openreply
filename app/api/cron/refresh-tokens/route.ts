import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { decryptToken, encryptToken } from "@/lib/meta/oauth";
import { refreshLongLivedToken } from "@/lib/meta/client";
import { refreshUnifiedToken } from "@/lib/meta/unified";
import { refreshThreadsAccessToken } from "@/lib/threads/client";

const DAYS_BEFORE_EXPIRY = 10;

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET || process.env.NEXTAUTH_SECRET;

  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() + DAYS_BEFORE_EXPIRY);
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const usageReset = await prisma.workspace.updateMany({
    where: { usagePeriodStart: { lt: monthStart } },
    data: {
      usagePeriodStart: monthStart,
      dmsSentThisPeriod: 0,
    },
  });

  // Both platforms live in one table but refresh through different endpoints,
  // so each platform is refreshed with its own call.
  const accountsToRefresh = await prisma.socialAccount.findMany({
    where: {
      accessToken: { not: "" },
      provider: "META",
      tokenExpiresAt: {
        not: null,
        lte: cutoffDate,
      },
    },
    select: {
      id: true,
      workspaceId: true,
      username: true,
      accessToken: true,
      platform: true,
      metaLogin: true,
      metaBusinessId: true,
    },
  });

  const results: Array<{
    socialAccountId: string;
    platform: string;
    username: string;
    status: "refreshed" | "failed";
    error?: string;
  }> = [];

  for (const account of accountsToRefresh) {
    try {
      const currentToken = decryptToken(account.accessToken);
      const refreshed =
        account.platform === "THREADS"
          ? await refreshThreadsAccessToken(currentToken)
          : account.metaLogin === "UNIFIED"
            ? await refreshUnifiedToken(currentToken, account.metaBusinessId)
            : await refreshLongLivedToken(currentToken);
      const encryptedToken = encryptToken(refreshed.accessToken);
      const newExpiry = new Date(Date.now() + refreshed.expiresIn * 1000);

      // Not when the account was connected again or moved to Zernio meanwhile.
      await prisma.socialAccount.updateMany({
        where: {
          id: account.id,
          provider: "META",
          accessToken: account.accessToken,
        },
        data: {
          accessToken: encryptedToken,
          tokenExpiresAt: newExpiry,
        },
      });

      results.push({
        socialAccountId: account.id,
        platform: account.platform,
        username: account.username,
        status: "refreshed",
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Unknown error";
      await prisma.operationalEvent.create({
        data: {
          workspaceId: account.workspaceId,
          source: "TOKEN_REFRESH",
          level: "ERROR",
          message: `Token refresh failed for @${account.username}: ${errorMessage}`,
          payload: {
            socialAccountId: account.id,
            platform: account.platform,
            username: account.username,
          },
        },
      });

      results.push({
        socialAccountId: account.id,
        platform: account.platform,
        username: account.username,
        status: "failed",
        error: errorMessage,
      });
    }
  }

  return NextResponse.json({
    success: true,
    data: {
      totalProcessed: accountsToRefresh.length,
      workspacesReset: usageReset.count,
      results,
    },
  });
}
