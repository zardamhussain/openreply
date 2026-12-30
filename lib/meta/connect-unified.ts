import { prisma } from "@/lib/db/client";
import { canConnectInstagramAccount } from "@/lib/instagram-accounts";
import { metaCredential } from "@/lib/instagram/context";
import { unsubscribeInstagramAccount } from "./client";
import { encryptToken } from "./oauth";
import {
  messagesAllowed,
  PUBLISH_PERMISSION,
  subscribeUnifiedAccount,
  type SharedInstagramAccount,
  type UnifiedConnection,
} from "./unified";

/** The columns that make a row a direct connection through Unified Login. */
export function unifiedAccountData(
  connection: UnifiedConnection,
  account: SharedInstagramAccount
) {
  return {
    username: account.username,
    name: account.name,
    provider: "META" as const,
    metaLogin: "UNIFIED" as const,
    metaBusinessId: connection.businessId,
    accessToken: encryptToken(connection.accessToken),
    tokenExpiresAt: connection.expiresAt,
    publishingGranted: connection.permissions.includes(PUBLISH_PERMISSION),
  };
}

/**
 * Save every Instagram account shared during the login: one token covers all
 * of them. An account that runs through Zernio, or that belongs to another
 * workspace, is left exactly as it is.
 */
export async function connectSharedAccounts(
  workspaceId: string,
  connection: UnifiedConnection
) {
  const connected: string[] = [];
  const messagesOff: string[] = [];
  /** In this workspace already, through Zernio. */
  const onZernio: string[] = [];

  for (const account of connection.accounts) {
    const { allowed, reason } = await canConnectInstagramAccount({
      workspaceId,
      instagramId: account.id,
    });
    if (reason === "on_zernio") onZernio.push(account.username);
    if (!allowed) continue;

    let webhookSubscribed = true;
    try {
      await subscribeUnifiedAccount(account.id, connection.accessToken);
    } catch (error) {
      webhookSubscribed = false;
      console.warn(
        "[Unified Login] Webhook subscription failed:",
        error instanceof Error ? error.message : "Unknown error"
      );
    }

    const data = { ...unifiedAccountData(connection, account), webhookSubscribed };
    const existing = await prisma.socialAccount.findUnique({
      where: {
        platform_platformUserId: {
          platform: "INSTAGRAM",
          platformUserId: account.id,
        },
      },
    });
    if (existing) {
      const updated = await prisma.socialAccount.updateMany({
        where: { id: existing.id, workspaceId, provider: "META" },
        data,
      });
      if (!updated.count) continue;
      if (existing.metaLogin !== "UNIFIED") {
        // The two logins number conversations and messages differently, and
        // each would report every message if both stayed subscribed.
        await prisma.providerSnapshot.deleteMany({
          where: { socialAccountId: existing.id },
        });
        try {
          await unsubscribeInstagramAccount(account.id, metaCredential(existing));
        } catch {
          console.warn(
            "[Unified Login] The previous login's webhook could not be removed"
          );
        }
      }
    } else {
      await prisma.socialAccount.create({
        data: { ...data, workspaceId, platformUserId: account.id },
      });
    }

    connected.push(account.username);
    const allowedMessages = await messagesAllowed({
      login: "UNIFIED",
      accessToken: connection.accessToken,
      instagramId: account.id,
    });
    if (allowedMessages === false) messagesOff.push(account.username);
  }

  return { connected, messagesOff, onZernio };
}
