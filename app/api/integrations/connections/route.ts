import { prisma } from "@/lib/db/client";
import { getCurrentWorkspaceContext } from "@/lib/workspace-access";
import { ApiError, apiError, checkOrigin } from "@/lib/integrations/http";

async function currentOwner() {
  const context = await getCurrentWorkspaceContext();
  if (!context) throw new ApiError("Sign in required", 401);
  return { workspaceId: context.workspaceId, userId: context.userId };
}

export async function GET() {
  try {
    const connections = await prisma.mcpOAuthGrant.findMany({
      where: { ...await currentOwner(), revokedAt: null, codeUsedAt: { not: null },
        tokens: { some: { rotatedAt: null, OR: [{accessExpiresAt:{gt:new Date()}},{refreshExpiresAt:{gt:new Date()}}] } } },
      select: { id: true, client: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    });
    return Response.json({ connections }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return apiError(error); }
}

export async function DELETE(request: Request) {
  try {
    checkOrigin(request);
    const id = new URL(request.url).searchParams.get("id");
    if (!id) throw new ApiError("Connection ID required");
    const result = await prisma.mcpOAuthGrant.updateMany({
      where: { ...await currentOwner(), id, revokedAt: null }, data: { revokedAt: new Date() },
    });
    if (!result.count) throw new ApiError("Connection not found", 404);
    return Response.json({ success: true });
  } catch (error) { return apiError(error); }
}
