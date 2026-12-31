import { prisma } from "@/lib/db/client";
import { whereAnyId } from "@/lib/instagram/account-ids";
import { learnInstagramIds } from "@/lib/zernio/learn-instagram-ids";

/**
 * Whether an account that Meta just showed can be saved as a new or renewed
 * direct connection. The same account may be here already through Zernio, under
 * Zernio's own ID and in any workspace.
 */
export async function canConnectInstagramAccount({
  workspaceId,
  instagramId,
  username,
}: {
  workspaceId: string;
  /** Meta's ID of the professional account. */
  instagramId: string;
  username: string;
}) {
  const select = { workspaceId: true, provider: true } as const;
  const find = () =>
    prisma.socialAccount.findFirst({
      where: { platform: "INSTAGRAM", ...whereAnyId([instagramId]) },
      select,
    });
  let existingAccount = await find();
  if (!existingAccount) {
    await learnInstagramIds();
    existingAccount = await find();
  }
  // Zernio did not say which account this one is, and it has the same name. It
  // could be the same, so it is treated as such: the switch then finds out.
  existingAccount ??= await prisma.socialAccount.findFirst({
    where: {
      platform: "INSTAGRAM",
      provider: "ZERNIO",
      instagramId: null,
      username: { equals: username, mode: "insensitive" },
    },
    select,
  });

  if (!existingAccount) {
    const unsure = await prisma.socialAccount.count({
      where: { platform: "INSTAGRAM", provider: "ZERNIO", instagramId: null },
    });
    if (unsure)
      console.warn(`[Meta login] Zernio did not say which accounts ${unsure} of its connections are`);
  }

  if (existingAccount && existingAccount.workspaceId !== workspaceId) {
    return {
      allowed: false,
      reason: "already_connected" as const,
    };
  }
  // Connecting would replace the Zernio connection without its checks. Moving
  // an account has its own action.
  if (existingAccount?.provider === "ZERNIO") {
    return { allowed: false, reason: "on_zernio" as const };
  }

  return {
    allowed: true,
    reason: null,
  };
}

export async function getWorkspaceInstagramAccount(
  workspaceId: string,
  instagramAccountId?: string | null
) {
  if (instagramAccountId && instagramAccountId !== "all") {
    return prisma.socialAccount.findFirst({
      where: { id: instagramAccountId, workspaceId, platform: "INSTAGRAM" },
    });
  }

  return prisma.socialAccount.findFirst({
    where: { workspaceId, platform: "INSTAGRAM" },
    orderBy: { connectedAt: "desc" },
  });
}

