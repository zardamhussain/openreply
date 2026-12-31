import { canConnectInstagramAccount } from "@/lib/instagram-accounts";
import { encryptToken } from "./oauth";
import { saveMetaAccount } from "./save-account";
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
      username: account.username,
    });
    if (reason === "on_zernio") onZernio.push(account.username);
    if (!allowed) continue;

    const saved = await saveMetaAccount({
      workspaceId,
      platformUserId: account.id,
      data: unifiedAccountData(connection, account),
      subscribe: () => subscribeUnifiedAccount(account.id, connection.accessToken),
    });
    if (!saved) continue;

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
