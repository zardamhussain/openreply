import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { createZernioContext } from "@/lib/zernio/context";
import { getZernioAccountProfile } from "@/lib/zernio/read-content";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 },
    );
  }

  const requestedId = request.nextUrl.searchParams.get("socialAccountId");

  const account = await prisma.socialAccount.findFirst({
    where: {
      workspaceId,
      platform: "YOUTUBE",
      ...(requestedId ? { id: requestedId } : {}),
    },
    orderBy: { connectedAt: "desc" },
    select: {
      id: true,
      provider: true,
      zernioAccountId: true,
      zernioConnectionId: true,
    },
  });
  if (!account || account.provider !== "ZERNIO") {
    return NextResponse.json(
      { success: false, error: "YouTube account not connected" },
      { status: 400 },
    );
  }

  try {
    const context = await createZernioContext({
      workspaceId,
      zernioAccountId: account.zernioAccountId,
      zernioConnectionId: account.zernioConnectionId,
      platform: "youtube",
    });
    const profile = await getZernioAccountProfile({
      apiKey: context.apiKey,
      accountId: context.accountId,
      platform: "youtube",
    });
    return NextResponse.json(
      { success: true, data: profile },
      { headers: { "Cache-Control": "private, max-age=300" } },
    );
  } catch (err) {
    console.error("[YouTube Profile] Error:", err);
    return NextResponse.json(
      { success: false, error: "Failed to load profile" },
      { status: 500 },
    );
  }
}
