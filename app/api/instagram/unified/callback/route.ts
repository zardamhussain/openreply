import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import { connectSharedAccounts } from "@/lib/meta/connect-unified";
import { verifyOAuthState } from "@/lib/meta/oauth";
import {
  completeUnifiedLogin,
  missingPermissions,
  unifiedRedirectUri,
} from "@/lib/meta/unified";
import { canManageWorkspace } from "@/lib/workspace-access";

/** Where Meta sends the browser after Unified Login. */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const baseUrl = getBaseUrl();
  const settings = (instagram: string, extra: Record<string, string> = {}) =>
    NextResponse.redirect(
      `${baseUrl}/settings?${new URLSearchParams({ instagram, ...extra })}`
    );

  // Meta reports a cancelled login as `access_denied`, and a login it could
  // not show at all (such as a wrong configuration) as an error code.
  if (params.get("error") === "access_denied") return settings("denied");
  const loginError =
    params.get("error_message") ??
    params.get("error_description") ??
    params.get("error") ??
    params.get("error_code");
  if (loginError)
    return settings("failed", { reason: loginError.slice(0, 200) });

  const code = params.get("code");
  const state = verifyOAuthState(params.get("state"));
  if (!code || !state) return settings("invalid");

  const session = await auth();
  if (!session?.user?.id) return NextResponse.redirect(`${baseUrl}/login`);
  if (state.userId !== session.user.id) return settings("invalid");

  const membership = await prisma.workspaceMember.findFirst({
    where: { workspaceId: state.workspaceId, userId: session.user.id },
  });
  if (!membership || !canManageWorkspace(membership.role))
    return settings("forbidden");

  try {
    const connection = await completeUnifiedLogin(
      code,
      unifiedRedirectUri(baseUrl)
    );
    const missing = missingPermissions(connection.permissions, "required");
    if (missing.length)
      return settings("missing_permissions", { missing: missing.join(",") });
    if (!connection.accounts.length) return settings("no_accounts");

    const result = await connectSharedAccounts(state.workspaceId, connection);
    if (!result.connected.length) return settings("already_connected");
    if (result.messagesOff.length)
      return settings("messages_off", { username: result.messagesOff.join(",") });
    const limited = missingPermissions(connection.permissions, "all");
    if (limited.length)
      return settings("limited", { missing: limited.join(",") });
    return NextResponse.redirect(`${baseUrl}/dashboard?connected=true`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Unknown error";
    console.error("[Unified Login] Connection failed:", reason);
    // The only diagnostic a self-hoster gets for a failed connect.
    await prisma.operationalEvent
      .create({
        data: {
          source: "SYSTEM",
          level: "ERROR",
          workspaceId: state.workspaceId,
          message: "Instagram connection failed",
          payload: { reason },
        },
      })
      .catch(() => {});
    return settings("failed", { reason: reason.slice(0, 200) });
  }
}
