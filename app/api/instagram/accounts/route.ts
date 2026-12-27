import { NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";

export const runtime = "nodejs";

/** What the inbox reads to fill its account picker. */
export interface InstagramAccountsResponse {
  instagramAccounts: {
    id: string;
    username: string;
    platformUserId: string;
    name: string | null;
  }[];
  selectedInstagramAccountId: string | null;
}

/**
 * The workspace's connected Instagram accounts — just enough for an account
 * selector. This is a single indexed query, unlike /api/dashboard/stats which
 * runs the full analytics aggregation. Pages that only need the account list
 * (e.g. the inbox) should use this so they aren't gated on heavy stats.
 */
export async function GET() {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const instagramAccounts = await prisma.socialAccount.findMany({
    where: { workspaceId, platform: "INSTAGRAM" },
    orderBy: { connectedAt: "desc" },
    select: { id: true, username: true, platformUserId: true, name: true },
  });

  const data: InstagramAccountsResponse = {
    instagramAccounts,
    selectedInstagramAccountId: instagramAccounts[0]?.id ?? null,
  };
  return NextResponse.json({ success: true, data });
}
