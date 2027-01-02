import { NextRequest, NextResponse } from "next/server";
import { getCurrentUserId, getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { listWorkspaceAccounts } from "@/lib/accounts";
import { chartBuckets, dayIn, readPeriod, type BucketUnit } from "@/lib/date-range";
import {
  countContacts,
  countDeliveries,
  countWorkspaceClicks,
} from "@/lib/tracking/counts";
import { calculateCtr, summarizeDmStatuses } from "@/lib/tracking/analytics";

const RECENT_SHOWN = 5;

/** `from`, `to` and `tz` pick the period; see readPeriod. */
export interface DashboardStats {
  userName: string | null;
  /** Everyone who ever interacted, whatever the period. */
  contactsCount: number;
  /** Campaigns that are on now, whatever the period. */
  activeAutomations: number;
  dmsSent: number;
  dmsSkipped: number;
  dmsFailed: number;
  clicks: number;
  /** Null when nothing was sent in the period. */
  ctr: number | null;
  chart: { unit: BucketUnit; bars: { start: string; count: number }[] };
  recentLogs: Array<{
    id: string;
    commenterName: string | null;
    commentText: string;
    status: string;
    socialAccount: { username: string };
  }>;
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

  const userId = await getCurrentUserId();
  const requestedSocialAccountId =
    request.nextUrl.searchParams.get("socialAccountId");
  const selectedAccountId =
    requestedSocialAccountId && requestedSocialAccountId !== "all"
      ? requestedSocialAccountId
      : null;
  const accountFilter = selectedAccountId
    ? { socialAccountId: selectedAccountId }
    : {};

  const { start, end, days, timeZone } = period;
  const inPeriod = {
    workspaceId,
    ...accountFilter,
    createdAt: { ...(start ? { gte: start } : {}), lt: end },
  };

  async function countPeriod() {
    let from = days.from;
    if (from === null) {
      // All time starts with the first delivery.
      const first = await prisma.deliveryLog.findFirst({
        where: { workspaceId: workspaceId!, ...accountFilter },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
      });
      from = first ? dayIn(first.createdAt, timeZone) : days.to;
      if (from > days.to) from = days.to;
    }
    const { unit, starts } = chartBuckets(from, days.to, timeZone);
    const rows = await countDeliveries(
      workspaceId!,
      selectedAccountId,
      starts,
      end
    );
    return {
      ...summarizeDmStatuses(
        rows.map((row) => ({ status: row.status, _count: row.count }))
      ),
      chart: {
        unit,
        bars: starts.map((barStart, i) => ({
          start: barStart.toISOString(),
          count:
            rows.find((row) => row.bucket === i && row.status === "SENT")
              ?.count ?? 0,
        })),
      },
    };
  }

  const [
    accounts,
    activeAutomations,
    deliveries,
    clicks,
    recentLogs,
    user,
    contactsCount,
  ] = await Promise.all([
    listWorkspaceAccounts(workspaceId),
    prisma.automation.count({
      where: { workspaceId, isActive: true, ...accountFilter },
    }),
    countPeriod(),
    countWorkspaceClicks(workspaceId, selectedAccountId, start, end),
    prisma.deliveryLog.findMany({
      where: inPeriod,
      orderBy: { createdAt: "desc" },
      take: RECENT_SHOWN,
      select: {
        id: true,
        commenterName: true,
        commentText: true,
        status: true,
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

  const userName =
    user?.name?.trim().split(/\s+/)[0] ||
    user?.email?.split("@")[0] ||
    null;

  const stats: DashboardStats = {
    userName,
    contactsCount,
    activeAutomations,
    dmsSent: deliveries.sent,
    dmsSkipped: deliveries.skipped,
    dmsFailed: deliveries.failed,
    clicks,
    ctr: deliveries.sent > 0 ? calculateCtr(clicks, deliveries.sent) : null,
    chart: deliveries.chart,
    recentLogs,
  };
  return NextResponse.json({ success: true, data: { ...accounts, ...stats } });
}
