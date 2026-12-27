import { NextResponse } from "next/server";
import { listWorkspaceAccounts } from "@/lib/accounts";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";

/**
 * Connected accounts and workspace usage, without the analytics that
 * /api/dashboard/stats adds. Pages that only need an account list use this.
 */
export async function GET() {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const [workspace, accounts] = await Promise.all([
    prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { name: true, dmsSentThisPeriod: true },
    }),
    listWorkspaceAccounts(workspaceId),
  ]);

  return NextResponse.json({ success: true, data: { workspace, ...accounts } });
}
