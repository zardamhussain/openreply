import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { whereAnyId } from "@/lib/instagram/account-ids";
import { metaCredential } from "@/lib/instagram/context";
import { unsubscribeInstagramAccount } from "./client";

type AccountData = Omit<
  Prisma.SocialAccountUncheckedCreateInput,
  "workspaceId" | "platformUserId" | "instagramId" | "zernioUserId" | "provider" | "webhookSubscribed"
> & { metaLogin: "INSTAGRAM" | "UNIFIED" };

/**
 * Save a direct Meta connection, from either login, and make sure that only
 * this login sends the account's events: Meta reports every message once per
 * login that is subscribed.
 *
 * The row stays locked meanwhile. Otherwise two logins that overlap could each
 * remove the subscription the other one just made.
 *
 * False when the account belongs to another workspace or runs through Zernio.
 */
export async function saveMetaAccount({
  workspaceId,
  platformUserId,
  data,
  subscribe,
}: {
  workspaceId: string;
  platformUserId: string;
  data: AccountData;
  subscribe: () => Promise<unknown>;
}): Promise<boolean> {
  const save = () =>
    prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM "SocialAccount"
          WHERE platform = 'INSTAGRAM'
            AND ${platformUserId} IN ("platformUserId", "instagramId", "zernioUserId")
          ORDER BY id FOR NO KEY UPDATE`;
        const found = await tx.socialAccount.findMany({
          where: { platform: "INSTAGRAM", ...whereAnyId([platformUserId]) },
        });
        if (found.some((row) => row.workspaceId !== workspaceId || row.provider !== "META"))
          return false;
        const existing = found[0];

        const webhookSubscribed = await subscribe().then(
          () => true,
          (error: unknown) => {
            console.warn(
              "[Meta login] Webhook subscription failed:",
              error instanceof Error ? error.message : "Unknown error"
            );
            return false;
          }
        );
        if (!existing) {
          await tx.socialAccount.create({
            data: { ...data, webhookSubscribed, workspaceId, platformUserId, instagramId: platformUserId, provider: "META" },
          });
          return true;
        }
        await tx.socialAccount.update({
          where: { id: existing.id },
          data: { ...data, webhookSubscribed, instagramId: platformUserId },
        });
        // Rows from before Unified Login have no value: the original login.
        if ((existing.metaLogin ?? "INSTAGRAM") === data.metaLogin) return true;

        // The two logins number conversations and messages differently.
        await tx.providerSnapshot.deleteMany({ where: { socialAccountId: existing.id } });
        try {
          await unsubscribeInstagramAccount(platformUserId, metaCredential(existing));
        } catch {
          // Its messages are then reported twice; see provider-overlap.ts.
          console.warn("[Meta login] The previous login's webhook could not be removed");
        }
        return true;
      },
      { maxWait: 10_000, timeout: 60_000 }
    );
  try {
    return await save();
  } catch (error) {
    // Another login created the row first. Now there is one to update.
    if (error instanceof Error && "code" in error && error.code === "P2002") return save();
    throw error;
  }
}
