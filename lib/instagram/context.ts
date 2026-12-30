import { decryptToken } from "@/lib/meta/oauth";
import type { MetaCredential } from "@/lib/meta/client";
import { createZernioContext } from "@/lib/zernio/context";

export type InstagramContext =
  | { provider: "META"; accessToken: MetaCredential }
  | {
      provider: "ZERNIO";
      apiKey: string;
      accountId: string;
      instagramId: string;
      operationId?: string;
      conversationId?: string;
    };

export type ProviderAccount = {
  provider: "META" | "ZERNIO";
  workspaceId: string;
  zernioAccountId: string | null;
  zernioConnectionId: string | null;
  platformUserId: string;
  accessToken: string;
  /** Which Meta login the token came from. Null is the original one. */
  metaLogin: "INSTAGRAM" | "UNIFIED" | null;
};

/** The stored Meta token, together with where it has to be used. */
export function metaCredential(
  account: Pick<ProviderAccount, "accessToken" | "metaLogin" | "platformUserId">
): MetaCredential {
  const accessToken = decryptToken(account.accessToken);
  return account.metaLogin === "UNIFIED"
    ? { login: "UNIFIED", accessToken, instagramId: account.platformUserId }
    : accessToken;
}

export function hasInstagramCredentials(
  account: Pick<ProviderAccount, "provider" | "accessToken" | "zernioAccountId">
) {
  return account.provider === "ZERNIO"
    ? Boolean(account.zernioAccountId)
    : Boolean(account.accessToken);
}

export async function createInstagramContext(
  account: ProviderAccount,
  operationId?: string,
  conversationId?: string,
): Promise<InstagramContext> {
  if (account.provider !== "ZERNIO")
    return { provider: "META", accessToken: metaCredential(account) };
  const { apiKey, accountId } = await createZernioContext({
    workspaceId: account.workspaceId,
    zernioAccountId: account.zernioAccountId,
    zernioConnectionId: account.zernioConnectionId,
    platform: "instagram",
  });
  return {
    provider: "ZERNIO",
    apiKey,
    accountId,
    instagramId: account.platformUserId,
    ...(conversationId ? { conversationId } : {}),
    ...(operationId ? { operationId } : {}),
  };
}

export type ZernioContext = Extract<InstagramContext, { provider: "ZERNIO" }>;
