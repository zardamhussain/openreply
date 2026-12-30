import { prisma } from "@/lib/db/client";

/**
 * A workspace's connected accounts, newest first. Campaigns, inboxes and logs
 * are Instagram and Threads only. YouTube channels publish posts and cannot
 * start a campaign, so they are kept apart from the lists those screens use.
 */
export async function listWorkspaceAccounts(workspaceId: string) {
  const accounts = await prisma.socialAccount.findMany({
    where: { workspaceId },
    orderBy: { connectedAt: "desc" },
    select: {
      id: true,
      username: true,
      platformUserId: true,
      platform: true,
      name: true,
      provider: true,
      metaLogin: true,
      tokenExpiresAt: true,
      webhookSubscribed: true,
      zernioAccountId: true,
    },
  }).then((rows) =>
    rows.map(({ zernioAccountId, ...account }) => ({
      ...account,
      /** Where the account can be moved without losing its history. */
      canSwitchTo:
        account.platform !== "INSTAGRAM"
          ? null
          : account.provider === "ZERNIO"
            ? ("META" as const)
            : zernioAccountId
              ? ("ZERNIO" as const)
              : null,
    }))
  );

  return {
    socialAccount: accounts[0] ?? null,
    socialAccounts: accounts.filter((a) => a.platform !== "YOUTUBE"),
    youtubeAccounts: accounts.filter((a) => a.platform === "YOUTUBE"),
  };
}
