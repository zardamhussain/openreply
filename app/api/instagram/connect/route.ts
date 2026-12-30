import { NextResponse } from "next/server";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";
import {
  getBaseUrl,
  getMissingInstagramOAuthEnv,
  getMissingUnifiedLoginEnv,
  preferredInstagramLogin,
} from "@/lib/env";
import { createOAuthState, getAuthorizationUrl } from "@/lib/meta/oauth";
import { getUnifiedAuthorizationUrl, unifiedRedirectUri } from "@/lib/meta/unified";

export async function GET(request?: Request) {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.redirect(`${getBaseUrl()}/login`);
  }
  if (!canManageWorkspace(context.role)) {
    return NextResponse.redirect(`${getBaseUrl()}/settings?instagram=forbidden`);
  }

  const query = request ? new URL(request.url).searchParams : null;
  // `?login=instagram` still reaches the original login when both are set up.
  const login =
    query?.get("login") === "instagram" ? "INSTAGRAM" : preferredInstagramLogin();

  // Building the login URL and its state calls requireEnv, which throws.
  // Without this check an incomplete .env surfaces as a 500 on a plain <a>
  // navigation, which reads to the user as the button doing nothing at all.
  const missingEnv =
    login === "UNIFIED" ? getMissingUnifiedLoginEnv() : getMissingInstagramOAuthEnv();
  if (missingEnv.length > 0) {
    return NextResponse.redirect(
      `${getBaseUrl()}/settings?instagram=misconfigured&missing=${encodeURIComponent(
        missingEnv.join(",")
      )}`
    );
  }

  if (login === "UNIFIED") {
    return NextResponse.redirect(
      getUnifiedAuthorizationUrl(
        unifiedRedirectUri(getBaseUrl()),
        createOAuthState(context.workspaceId, { userId: context.userId })
      )
    );
  }

  const redirectUri = `${getBaseUrl()}/api/instagram/callback`;
  const state = createOAuthState(context.workspaceId);

  return NextResponse.redirect(
    getAuthorizationUrl(redirectUri, state, query?.get("publishing") === "1")
  );
}
