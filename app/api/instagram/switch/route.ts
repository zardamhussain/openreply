import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { getBaseUrl, getMissingUnifiedLoginEnv } from "@/lib/env";
import { describePost, MAX_POSTS_TO_MOVE, planPosts } from "@/lib/instagram/switch-posts";
import { alreadyOn, SwitchError, switchToZernio } from "@/lib/instagram/switch-provider";
import { createOAuthState } from "@/lib/meta/oauth";
import { getUnifiedAuthorizationUrl, unifiedRedirectUri } from "@/lib/meta/unified";
import { ConnectionError, readBody, withZernioManagement } from "@/lib/zernio/route-handler";

const bodySchema = z.object({
  socialAccountId: z.string().min(1),
  to: z.enum(["META", "ZERNIO"]),
  movePosts: z.boolean().default(false),
});

async function findSwitchable(workspaceId: string, id: string, to: "META" | "ZERNIO") {
  const account = await prisma.socialAccount.findFirst({
    where: {
      id,
      workspaceId,
      platform: "INSTAGRAM",
      ...(to === "META" ? { provider: "ZERNIO" } : { provider: "META", zernioAccountId: { not: null } }),
    },
    select: { id: true },
  });
  if (!account) throw new ConnectionError("This account cannot be switched. Reload the page.", 404);
  return account;
}

/** What a switch would do with the account's scheduled posts. Changes nothing. */
export const GET = withZernioManagement(async ({ workspaceId }, request) => {
  const query = new URL(request.url).searchParams;
  const to = query.get("to") === "ZERNIO" ? "ZERNIO" : "META";
  const account = await findSwitchable(workspaceId, query.get("socialAccountId") ?? "", to);
  const plan = await planPosts(prisma, account.id, to);
  return NextResponse.json({
    success: true,
    data: {
      missingSettings: to === "META" ? getMissingUnifiedLoginEnv() : [],
      maxPosts: MAX_POSTS_TO_MOVE,
      atZernio: plan.atZernio.map(describePost),
      busy: plan.busy.map(describePost),
      unsupported: plan.unsupported.map(describePost),
      unconfirmed: plan.unconfirmed.map(describePost),
    },
  });
});

/**
 * Moving to Meta starts with a login there, and the switch happens when Meta
 * sends the browser back. Moving back to Zernio needs no login.
 */
export const POST = withZernioManagement(async ({ workspaceId, userId }, request) => {
  const { socialAccountId, to, movePosts } = await readBody(request, bodySchema);
  const account = await findSwitchable(workspaceId, socialAccountId, to);
  if (to === "META") {
    const missing = getMissingUnifiedLoginEnv();
    if (missing.length) throw new ConnectionError(`Missing settings: ${missing.join(", ")}`);
    const state = createOAuthState(workspaceId, { userId, switch: { accountId: account.id, movePosts } });
    return NextResponse.json({
      success: true,
      data: { authUrl: getUnifiedAuthorizationUrl(unifiedRedirectUri(getBaseUrl()), state) },
    });
  }
  try {
    const username = await switchToZernio({ workspaceId, accountId: account.id });
    return NextResponse.json({ success: true, data: { username } });
  } catch (error) {
    const done = await alreadyOn("ZERNIO", workspaceId, account.id).catch(() => null);
    if (done) return NextResponse.json({ success: true, data: { username: done } });
    const reason = error instanceof SwitchError ? error.reason : "unexpected";
    if (reason === "unexpected")
      console.error("[Switch] Back to Zernio failed:", error instanceof Error ? error.message : "Unknown error");
    const names = error instanceof SwitchError ? error.names.slice(0, 20) : [];
    return NextResponse.json({ success: false, reason, names }, { status: 409 });
  }
});
