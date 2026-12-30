/**
 * Move one connected Instagram account between Zernio and a direct Meta
 * connection. The account keeps its row, so its campaigns, logs, clicks,
 * follower history and the links already sent in DMs stay with it.
 *
 * Everything is checked first. Then one transaction changes the account and
 * its posts, and takes waiting posts off Zernio's schedule as its last step.
 * If any part fails, the transaction is rolled back and posts already taken
 * off are handed to Zernio again.
 */
import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import { unsubscribeInstagramAccount, type MetaCredential } from "@/lib/meta/client";
import { unifiedAccountData } from "@/lib/meta/connect-unified";
import { decryptToken } from "@/lib/meta/oauth";
import {
  messagesAllowed,
  missingPermissions,
  subscribeUnifiedAccount,
  type UnifiedConnection,
} from "@/lib/meta/unified";
import { forgetSchedule } from "@/lib/polling/sweep-schedule";
import {
  cancelRemotePublication,
  PublicationRejectedError,
  validatePublishingCapability,
} from "@/lib/scheduler/provider";
import { ensureWebhook, listInstagramAccounts } from "@/lib/zernio/manage-remote";
import {
  createInstagramContext,
  getRecentMediaComments,
  getUserInfo,
  MetaApiError,
  RateLimitError,
  TokenExpiredError,
  type InstagramContext,
} from "./provider";
import { MAX_POSTS_TO_MOVE, planPosts, type SwitchPlan } from "./switch-posts";
import type { SwitchReason } from "./switch-reasons";

export class SwitchError extends Error {
  constructor(
    public reason: SwitchReason,
    /** Names to show with the reason: accounts or permissions. */
    public names: string[] = []
  ) {
    super(reason);
  }
}

const HANDLED_SINCE_MS = 72 * 3_600_000;
const CAMPAIGNS_TO_CHECK = 5;

/**
 * Read a few campaign posts through the new connection. It has to know the
 * posts by the IDs the campaigns hold, and number comments the same way:
 * that number is what stops a comment from being answered twice.
 */
async function checkHistory(context: InstagramContext, accountId: string) {
  const campaigns = await prisma.automation.findMany({
    where: { socialAccountId: accountId, isActive: true, postId: { not: null } },
    distinct: ["postId"],
    orderBy: { createdAt: "desc" },
    take: CAMPAIGNS_TO_CHECK,
    select: { postId: true },
  });
  if (!campaigns.length) return;

  const since = new Date(Date.now() - HANDLED_SINCE_MS);
  const results = await Promise.all(
    campaigns.map(({ postId }) =>
      getRecentMediaComments({
        context,
        mediaId: postId!,
        sinceMs: since.getTime(),
        max: 50,
      }).catch((error: unknown) => {
        // The connection answered, and does not know this post.
        if (
          error instanceof MetaApiError &&
          !(error instanceof RateLimitError) &&
          !(error instanceof TokenExpiredError) &&
          error.code < 500
        )
          return null;
        throw error;
      })
    )
  );
  const comments = results.flatMap((result) => result ?? []);
  if (results.every((result) => result === null)) throw new SwitchError("campaign_posts");
  if (!comments.length) return;

  const handled = await prisma.deliveryLog.findMany({
    where: { socialAccountId: accountId, createdAt: { gte: since } },
    select: { commentId: true, commentText: true, commenterName: true },
    orderBy: { createdAt: "desc" },
    take: 1000,
  });
  const ids = new Set(handled.map((log) => log.commentId));
  if (comments.some((comment) => ids.has(comment.id))) return;
  const key = (name: string | null | undefined, text: string) =>
    `${name?.toLowerCase()}\n${text.trim()}`;
  const answered = new Set(
    handled.filter((log) => log.commenterName).map((log) => key(log.commenterName, log.commentText))
  );
  // The same person's same words under a number OpenReply has never seen.
  if (comments.some((c) => c.from?.username && answered.has(key(c.from.username, c.text))))
    throw new SwitchError("comment_ids");
}

function refuse(plan: SwitchPlan, movePosts: boolean) {
  if (plan.busy.length) throw new SwitchError("posts_busy");
  if (plan.unsupported.length) throw new SwitchError("posts_unsupported");
  if (plan.atZernio.length && !movePosts) throw new SwitchError("posts_waiting");
  if (plan.atZernio.length > MAX_POSTS_TO_MOVE) throw new SwitchError("posts_too_many");
}

/** A post appeared or changed between choosing what to lock and locking it. */
class PlanChanged extends Error {}

type Move = {
  accountId: string;
  workspaceId: string;
  from: "META" | "ZERNIO";
  to: "META" | "ZERNIO";
  movePosts: boolean;
  data: Prisma.SocialAccountUncheckedUpdateInput;
};

async function moveOnce({ accountId, workspaceId, from, to, movePosts, data }: Move) {
  /** Posts that left Zernio's schedule, in case the rest fails. */
  const taken: string[] = [];
  try {
    await prisma.$transaction(
      async (tx) => {
        // Posts, then targets, then the account: the order the post worker and
        // saving a post use, so neither can deadlock with this.
        const open = await planPosts(tx, accountId, to);
        const targets = Object.values(open).flat();
        const postIds = [...new Set(targets.map((t) => t.postId))].sort();
        if (postIds.length) {
          await tx.$queryRaw`SELECT id FROM "ScheduledPost" WHERE id IN (${Prisma.join(postIds)}) ORDER BY id FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM "ScheduledPostTarget" WHERE "socialAccountId" = ${accountId} AND "postId" IN (${Prisma.join(postIds)}) ORDER BY id FOR UPDATE`;
        }
        // Not FOR UPDATE: that would hold up the logs of DMs being sent now.
        const [account] = await tx.$queryRaw<{ provider: string }[]>`
          SELECT provider::text AS provider FROM "SocialAccount"
          WHERE id = ${accountId} AND "workspaceId" = ${workspaceId}
          FOR NO KEY UPDATE`;
        if (account?.provider !== from) throw new SwitchError("changed");

        // Saving a post waits for the account from here on, so this is final.
        const plan = await planPosts(tx, accountId, to);
        const locked = new Set(targets.map((t) => t.id));
        if (Object.values(plan).flat().some((t) => !locked.has(t.id))) throw new PlanChanged();
        refuse(plan, movePosts);

        await tx.socialAccount.update({ where: { id: accountId }, data });
        await tx.scheduledPostTarget.updateMany({
          where: { id: { in: plan.local.map((t) => t.id) } },
          data: { provider: to },
        });
        await tx.scheduledPostTarget.updateMany({
          where: { id: { in: plan.atZernio.map((t) => t.id) } },
          data: {
            provider: to,
            status: "SCHEDULED",
            providerPostId: null,
            containerId: null,
            providerState: Prisma.DbNull,
            publicationGeneration: { increment: 1 },
            attempts: 0,
            nextAttemptAt: null,
            lastError: null,
            lastErrorCode: null,
          },
        });
        // Only a cache. Conversations have other IDs on the other connection.
        await tx.providerSnapshot.deleteMany({ where: { socialAccountId: accountId } });
        await tx.operationalEvent.create({
          data: {
            workspaceId,
            source: "SYSTEM",
            message: to === "META" ? "Instagram account switched to Meta" : "Instagram account switched to Zernio",
            payload: {
              socialAccountId: accountId,
              movedPosts: plan.atZernio.map((t) => t.postId),
              unconfirmedPosts: plan.unconfirmed.map((t) => t.postId),
            },
          },
        });

        if (!plan.atZernio.length) return;
        // `account` still points at Zernio in this copy.
        const zernioAccount = await prisma.socialAccount.findUniqueOrThrow({ where: { id: accountId } });
        for (const target of plan.atZernio) {
          const take = () => cancelRemotePublication(zernioAccount, target.providerPostId!);
          try {
            // Asking again is safe, and settles a first answer that was lost.
            await take().catch(take);
          } catch {
            throw new SwitchError("zernio_schedule");
          }
          taken.push(target.id);
        }
      },
      { maxWait: 10_000, timeout: 180_000 }
    );
  } catch (error) {
    if (taken.length) await handBack(workspaceId, taken);
    throw error;
  }
}

/**
 * The switch failed after some posts left Zernio's schedule. Zernio keeps them
 * as drafts, so they are handed over again as new posts.
 */
async function handBack(workspaceId: string, targetIds: string[]) {
  const restore = () =>
    prisma.$transaction([
      prisma.scheduledPostTarget.updateMany({
        where: { id: { in: targetIds }, provider: "ZERNIO", status: "PUBLISHING" },
        data: {
          status: "SCHEDULED",
          providerPostId: null,
          containerId: null,
          providerState: Prisma.DbNull,
          publicationGeneration: { increment: 1 },
          attempts: 0,
          nextAttemptAt: null,
        },
      }),
      prisma.operationalEvent.create({
        data: {
          workspaceId,
          source: "SYSTEM",
          level: "WARNING",
          message: "Posts handed to Zernio again after a failed switch",
          payload: { targetIds },
        },
      }),
    ]);
  try {
    await restore().catch(restore);
  } catch {
    console.error("[Switch] Posts taken off Zernio's schedule need rescheduling:", targetIds.join(", "));
  }
}

async function move(options: Move) {
  for (let attempt = 1; ; attempt++) {
    try {
      await moveOnce(options);
      break;
    } catch (error) {
      if (!(error instanceof PlanChanged)) throw error;
      if (attempt === 3) throw new SwitchError("posts_busy");
    }
  }
  // A comment that arrived during the switch may have been reported only to
  // the side that was not in charge. Look at every post again right away.
  await forgetSchedule(options.accountId).catch(() => {});
}

function findAccount(workspaceId: string, accountId: string) {
  return prisma.socialAccount.findFirst({
    where: { id: accountId, workspaceId, platform: "INSTAGRAM" },
  });
}

/** Finish a login at Meta that was started to move this account off Zernio. */
export async function switchToMeta({
  workspaceId,
  accountId,
  movePosts,
  connection,
}: {
  workspaceId: string;
  accountId: string;
  movePosts: boolean;
  connection: UnifiedConnection;
}) {
  const account = await findAccount(workspaceId, accountId);
  if (account?.provider !== "ZERNIO") throw new SwitchError("changed");

  const shared = connection.accounts.find((a) => a.id === account.platformUserId);
  if (!shared) {
    if (connection.accounts.some((a) => a.username.toLowerCase() === account.username.toLowerCase()))
      throw new SwitchError("id_mismatch");
    throw new SwitchError("wrong_account", connection.accounts.map((a) => `@${a.username}`));
  }
  const missing = missingPermissions(connection.permissions, "all");
  if (missing.length) throw new SwitchError("permissions", missing);

  const credential: MetaCredential = {
    login: "UNIFIED",
    accessToken: connection.accessToken,
    instagramId: shared.id,
  };
  const context: InstagramContext = { provider: "META", accessToken: credential };
  const profile = await getUserInfo({ context }).catch(() => null);
  if (!profile) throw new SwitchError("profile");
  if (profile.id !== account.platformUserId) throw new SwitchError("id_mismatch");
  if ((await messagesAllowed(credential)) === false) throw new SwitchError("messages_off");
  await checkHistory(context, accountId);
  refuse(await planPosts(prisma, accountId, "META"), movePosts);

  try {
    await subscribeUnifiedAccount(shared.id, connection.accessToken);
  } catch {
    throw new SwitchError("subscribe");
  }
  try {
    await move({
      accountId,
      workspaceId,
      from: "ZERNIO",
      to: "META",
      movePosts,
      // The Zernio IDs stay: they are the way back, and let taps on buttons
      // in DMs that Zernio sent still be recognised.
      data: { ...unifiedAccountData(connection, shared), webhookSubscribed: true },
    });
  } catch (error) {
    // An account that was on Meta before was already subscribed.
    if (!account.metaLogin)
      await unsubscribeInstagramAccount(shared.id, credential).catch(() => {});
    throw error;
  }
  return account.username;
}

/** The account in one of the workspace's Zernio connections, the last one first. */
async function findInZernio(workspaceId: string, account: { platformUserId: string; zernioConnectionId: string | null }) {
  const connections = await prisma.zernioConnection.findMany({
    where: { workspaceId, profileId: { not: null }, webhookId: { not: null } },
    orderBy: { createdAt: "asc" },
  });
  connections.sort(
    (a, b) => Number(b.id === account.zernioConnectionId) - Number(a.id === account.zernioConnectionId)
  );
  let unreachable = false;
  for (const connection of connections) {
    const apiKey = decryptToken(connection.apiKey);
    try {
      const remote = (await listInstagramAccounts({ apiKey, profileId: connection.profileId! })).find(
        (a) => a.platformUserId === account.platformUserId
      );
      if (remote) return { connection, apiKey, remote };
    } catch {
      unreachable = true;
    }
  }
  throw new SwitchError(unreachable ? "zernio_unreachable" : "not_in_zernio");
}

/** Move an account that came from Zernio back to it. */
export async function switchToZernio({ workspaceId, accountId }: { workspaceId: string; accountId: string }) {
  const account = await findAccount(workspaceId, accountId);
  if (account?.provider !== "META" || !account.zernioAccountId) throw new SwitchError("changed");

  const { connection, apiKey, remote } = await findInZernio(workspaceId, account);
  const target = {
    ...account,
    provider: "ZERNIO" as const,
    zernioAccountId: remote.id,
    zernioConnectionId: connection.id,
  };
  try {
    await validatePublishingCapability({ account: target, platform: "INSTAGRAM" });
    await checkHistory(await createInstagramContext(target), accountId);
    refuse(await planPosts(prisma, accountId, "ZERNIO"), false);
    await ensureWebhook({
      apiKey,
      workspaceId,
      connectionId: connection.id,
      secret: decryptToken(connection.webhookSecret),
      baseUrl: getBaseUrl(),
      webhookId: connection.webhookId,
    });
  } catch (error) {
    if (error instanceof SwitchError) throw error;
    throw new SwitchError(error instanceof PublicationRejectedError ? "zernio_health" : "zernio_unreachable");
  }

  await move({
    accountId,
    workspaceId,
    from: "META",
    to: "ZERNIO",
    movePosts: false,
    data: {
      provider: "ZERNIO",
      username: remote.username,
      name: remote.name,
      zernioAccountId: remote.id,
      zernioConnectionId: connection.id,
      webhookSubscribed: true,
      accessToken: "",
      tokenExpiresAt: null,
      publishingGranted: null,
      metaBusinessId: null,
      // `metaLogin` stays, so taps on buttons in DMs sent through Meta are
      // still recognised. The subscription at Meta stays for the same reason.
    },
  });
  return remote.username;
}
