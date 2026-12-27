import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserId, getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { listWorkspaceAccounts } from "@/lib/accounts";
import {
  countContacts,
  countSentSince,
  countWorkspaceClicks,
} from "@/lib/tracking/counts";
import {
  calculateCtr,
  normalizeTopKeywords,
  summarizeDmStatuses,
} from "@/lib/tracking/analytics";

export async function GET(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const userId = await getCurrentUserId();

  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekStart = new Date(todayStart);
  weekStart.setDate(weekStart.getDate() - 7);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const requestedSocialAccountId =
    request.nextUrl.searchParams.get("socialAccountId");
  const selectedAccountId =
    requestedSocialAccountId && requestedSocialAccountId !== "all"
      ? requestedSocialAccountId
      : null;
  const accountFilter = selectedAccountId
    ? { socialAccountId: selectedAccountId }
    : {};

  // The last seven days, oldest first, each starting at local midnight.
  const dayStarts = Array.from({ length: 7 }, (_, i) => {
    const day = new Date(todayStart);
    day.setDate(day.getDate() - (6 - i));
    return day;
  });

  const [
    workspace,
    accounts,
    totalAutomations,
    activeAutomations,
    sent,
    dmStatusCountsThisMonth,
    clicks,
    topKeywordRows,
    recentLogs,
    user,
    contactsCount,
  ] = await Promise.all([
    prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        name: true,
        dmsSentThisPeriod: true,
      },
    }),
    listWorkspaceAccounts(workspaceId),
    prisma.automation.count({ where: { workspaceId, ...accountFilter } }),
    prisma.automation.count({
      where: { workspaceId, isActive: true, ...accountFilter },
    }),
    countSentSince(workspaceId, selectedAccountId, [
      weekStart,
      monthStart,
      ...dayStarts,
    ]),
    prisma.deliveryLog.groupBy({
      by: ["status"],
      where: { workspaceId, createdAt: { gte: monthStart }, ...accountFilter },
      _count: { _all: true },
    }),
    countWorkspaceClicks(workspaceId, selectedAccountId, monthStart),
    prisma.deliveryLog.groupBy({
      by: ["matchedKeyword"],
      where: { workspaceId, matchedKeyword: { not: null }, ...accountFilter },
      _count: { _all: true },
    }),
    prisma.deliveryLog.findMany({
      where: { workspaceId, ...accountFilter },
      orderBy: { createdAt: "desc" },
      take: 10,
      include: {
        automation: { select: { name: true } },
        socialAccount: { select: { username: true } },
      },
    }),
    userId
      ? prisma.user.findUnique({
          where: { id: userId },
          select: { name: true, email: true },
        })
      : Promise.resolve(null),
    countContacts(workspaceId, selectedAccountId),
  ]);

  const [dmsSentWeek, dmsSentMonth, ...sentSinceDay] = sent.since;
  const dmsSentToday = sentSinceDay[6];
  const dailyDMs = dayStarts.map((dayStart, i) => ({
    date: dayStart.toLocaleDateString("en-US", { weekday: "short" }),
    count: sentSinceDay[i] - (sentSinceDay[i + 1] ?? 0),
  }));

  const monthlyStatusSummary = summarizeDmStatuses(
    dmStatusCountsThisMonth.map((row) => ({
      status: row.status,
      _count: row._count._all,
    }))
  );
  const topKeywords = normalizeTopKeywords(
    topKeywordRows.map((row) => ({
      matchedKeyword: row.matchedKeyword,
      _count: row._count._all,
    }))
  );

  const firstName =
    user?.name?.trim().split(/\s+/)[0] ||
    user?.email?.split("@")[0] ||
    null;

  return NextResponse.json({
    success: true,
    data: {
      userName: firstName,
      contactsCount,
      workspace,
      ...accounts,
      selectedSocialAccountId: selectedAccountId,
      totalAutomations,
      activeAutomations,
      dmsSentToday,
      dmsSentWeek,
      dmsSentMonth,
      dmsSkippedMonth: monthlyStatusSummary.skipped,
      dmsFailedMonth: monthlyStatusSummary.failed,
      totalDMs: sent.total,
      clicksThisMonth: clicks.month,
      totalClicks: clicks.total,
      ctrThisMonth: calculateCtr(clicks.month, dmsSentMonth),
      topKeywords,
      dailyDMs,
      recentLogs,
    },
  });
}
