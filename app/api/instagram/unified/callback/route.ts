import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import { alreadyOn, SwitchError, switchToMeta } from "@/lib/instagram/switch-provider";
import { connectSharedAccounts } from "@/lib/meta/connect-unified";
import { verifyOAuthState } from "@/lib/meta/oauth";
import {
  completeUnifiedLogin,
  type LoginCheck,
  MissingPermissionsError,
  missingPermissions,
  unifiedRedirectUri,
} from "@/lib/meta/unified";
import type { SwitchReason } from "@/lib/instagram/switch-reasons";
import { canManageWorkspace } from "@/lib/workspace-access";

/** Where Meta sends the browser after Unified Login. */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const baseUrl = getBaseUrl();
  const settings = (instagram: string, extra: Record<string, string> = {}) =>
    NextResponse.redirect(
      `${baseUrl}/settings?${new URLSearchParams({ instagram, ...extra })}`
    );

  const state = verifyOAuthState(params.get("state"));
  const switching = state?.switch;
  const notSwitched = async (reason: SwitchReason, names: string[] = []) => {
    // Another login for the same account may have finished in the meantime.
    const username =
      state && switching
        ? await alreadyOn("META", state.workspaceId, switching.accountId).catch(() => null)
        : null;
    if (username) return settings("switched", { to: "meta", username });
    return NextResponse.redirect(
      `${baseUrl}/settings?${new URLSearchParams([
        ["instagram", "switch_failed"],
        ["reason", reason],
        ...names.map((name) => ["name", name]),
      ])}`
    );
  };

  // Meta reports a cancelled login as `access_denied`, and a login it could
  // not show at all (such as a wrong configuration) as an error code.
  if (params.get("error") === "access_denied")
    return switching ? notSwitched("denied") : settings("denied");
  const loginError =
    params.get("error_message") ??
    params.get("error_description") ??
    params.get("error") ??
    params.get("error_code");
  if (loginError)
    return switching
      ? notSwitched("login", [loginError.slice(0, 200)])
      : settings("failed", { reason: loginError.slice(0, 200) });

  const code = params.get("code");
  if (!code || !state) return settings("invalid");

  const session = await auth();
  if (!session?.user?.id) return NextResponse.redirect(`${baseUrl}/login`);
  if (state.userId !== session.user.id) return settings("invalid");

  const membership = await prisma.workspaceMember.findFirst({
    where: { workspaceId: state.workspaceId, userId: session.user.id },
  });
  if (!membership || !canManageWorkspace(membership.role))
    return settings("forbidden");

  // Permission names, token type and dates only: never the token or the code.
  const recordCheck = async (check: LoginCheck) => {
    const complete = !check.missing.length && check.accountsGranted === true;
    const payload = { ...check, expiresAt: check.expiresAt?.toISOString() ?? "never" };
    console.info("[Unified Login] Granted:", JSON.stringify(payload));
    await prisma.operationalEvent
      .create({
        data: {
          source: "SYSTEM",
          level: complete ? "INFO" : "WARNING",
          workspaceId: state.workspaceId,
          message: "Instagram login checked",
          payload,
        },
      })
      .catch(() => {});
  };

  try {
    const connection = await completeUnifiedLogin(code, unifiedRedirectUri(baseUrl), {
      wanted: switching ? "all" : "required",
      onCheck: recordCheck,
    });
    if (switching) {
      const username = await switchToMeta({
        workspaceId: state.workspaceId,
        connection,
        ...switching,
      });
      return settings("switched", { to: "meta", username });
    }
    if (!connection.accounts.length) return settings("no_accounts");

    const result = await connectSharedAccounts(state.workspaceId, connection);
    if (!result.connected.length)
      return settings(result.onZernio.length ? "on_zernio" : "already_connected");
    if (result.messagesOff.length)
      return settings("messages_off", { username: result.messagesOff.join(",") });
    const limited = missingPermissions(connection.permissions, "all");
    if (limited.length)
      return settings("limited", { missing: limited.join(",") });
    return NextResponse.redirect(`${baseUrl}/dashboard?connected=true`);
  } catch (error) {
    if (error instanceof SwitchError)
      return notSwitched(error.reason, error.names);
    if (error instanceof MissingPermissionsError)
      return switching
        ? notSwitched("permissions", error.missing)
        : settings("missing_permissions", { missing: error.missing.join(",") });
    const reason = error instanceof Error ? error.message : "Unknown error";
    console.error("[Unified Login] Connection failed:", reason);
    // The only diagnostic a self-hoster gets for a failed connect.
    await prisma.operationalEvent
      .create({
        data: {
          source: "SYSTEM",
          level: "ERROR",
          workspaceId: state.workspaceId,
          message: switching
            ? "Instagram account not switched to Meta"
            : "Instagram connection failed",
          payload: { reason },
        },
      })
      .catch(() => {});
    if (switching) return notSwitched("unexpected", [reason.slice(0, 200)]);
    return settings("failed", { reason: reason.slice(0, 200) });
  }
}
