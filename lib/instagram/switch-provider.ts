/**
 * Move one connected Instagram account between Zernio and a direct Meta
 * connection. The account keeps its row, so its campaigns, logs, clicks,
 * follower history and the links already sent in DMs stay with it.
 *
 * Everything is checked first. Posts waiting at Zernio are then marked in the
 * database, before the first request that touches them. One transaction
 * changes the account and its posts, and takes the marked posts off Zernio's
 * schedule as its last step. If any part fails, or the process stops, the
 * transaction is rolled back and the marks remain: the post worker reads each
 * marked post at Zernio and puts it back (see lib/posts/moved-post.ts).
 */
import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import type { MetaCredential } from "@/lib/meta/client";
import { unifiedAccountData } from "@/lib/meta/connect-unified";
import { decryptToken } from "@/lib/meta/oauth";
import {
  messagesAllowed,
  missingPermissions,
  subscribeUnifiedAccount,
  type UnifiedConnection,
} from "@/lib/meta/unified";
import { SETTLE_MS } from "@/lib/posts/moved-post";
import { processPostJob } from "@/lib/posts/worker";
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
import { samePersonIds } from "./compare-people";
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
  /** Runs while no other login or switch can change the account. */
  prepare?: () => Promise<void>;
};

/** Lock the account and its open posts, and decide what happens to them. */
async function lockAndPlan(
  tx: Prisma.TransactionClient,
  { accountId, workspaceId, from, to, movePosts }: Move,
  mark: Date | null
) {
  // Posts, then targets, then the account: the order the post worker and
  // saving a post use, so neither can deadlock with this.
  const targets = Object.values(await planPosts(tx, accountId, to)).flat();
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
  const plan = await planPosts(tx, accountId, to, mark);
  const locked = new Set(targets.map((t) => t.id));
  if (Object.values(plan).flat().some((t) => !locked.has(t.id))) throw new PlanChanged();
  refuse(plan, movePosts);
  return plan;
}

/**
 * Save which posts are about to be taken off Zernio's schedule, before the
 * first request does so. Null when there are none.
 */
async function markPosts(options: Move) {
  return prisma.$transaction(async (tx) => {
    const { atZernio } = await lockAndPlan(tx, options, null);
    if (!atZernio.length) return null;
    const mark = new Date();
    await tx.scheduledPostTarget.updateMany({
      where: { id: { in: atZernio.map((t) => t.id) } },
      data: { switchStartedAt: mark, nextAttemptAt: new Date(mark.getTime() + SETTLE_MS) },
    });
    return mark;
  }, { timeout: 30_000 });
}

/** Posts that never left OpenReply go where the account goes. */
async function moveLocalPosts(tx: Prisma.TransactionClient, to: Move["to"], targets: SwitchPlan["local"]) {
  const now = new Date();
  for (const target of targets) {
    const waiting = to === "ZERNIO" && target.status === "SCHEDULED";
    await tx.scheduledPostTarget.update({
      where: { id: target.id },
      data: {
        provider: to,
        // The worker hands these to Zernio, and keeps at it until Zernio has them.
        ...(waiting ? { switchStartedAt: now } : {}),
        // Zernio still has this one as a draft: the worker reads it there first.
        ...(waiting && target.zernioDraftId
          ? { status: "PUBLISHING", providerPostId: target.zernioDraftId, attempts: 0, nextAttemptAt: now }
          : {}),
      },
    });
  }
}

async function moveOnce(options: Move) {
  const { accountId, workspaceId, to, data, prepare } = options;
  const mark = to === "META" ? await markPosts(options) : null;
  /** Posts Zernio was asked about. The others certainly did not change there. */
  const asked: string[] = [];
  try {
    await prisma.$transaction(
      async (tx) => {
        const plan = await lockAndPlan(tx, options, mark);
        if (plan.atZernio.some((t) => !t.switchStartedAt)) throw new PlanChanged();
        await prepare?.();

        await tx.socialAccount.update({ where: { id: accountId }, data });
        await moveLocalPosts(tx, to, plan.local);
        for (const target of plan.atZernio)
          await tx.scheduledPostTarget.update({
            where: { id: target.id },
            data: {
              provider: to,
              status: "SCHEDULED",
              providerPostId: null,
              zernioDraftId: target.providerPostId,
              switchStartedAt: null,
              containerId: null,
              providerState: Prisma.DbNull,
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
              personIds:
                data.personIdsMatch === undefined ? "not compared" : data.personIdsMatch ? "same" : "different",
            },
          },
        });

        // `account` still points at Zernio in this copy.
        const zernioAccount = await prisma.socialAccount.findUniqueOrThrow({ where: { id: accountId } });
        for (const target of plan.atZernio) {
          const take = async () => {
            // Fails once the transaction has timed out or lost its connection,
            // so nothing is taken off after the worker may have looked.
            await tx.$queryRaw`SELECT 1`;
            asked.push(target.id);
            await cancelRemotePublication(zernioAccount, target.providerPostId!);
          };
          try {
            // Asking again is safe, and settles a first answer that was lost.
            await take().catch(take);
          } catch {
            throw new SwitchError("zernio_schedule");
          }
        }
        // Last, because until now the other provider was still in charge.
        await tx.socialAccount.update({ where: { id: accountId }, data: { providerChangedAt: new Date() } });
      },
      { maxWait: 10_000, timeout: 180_000 }
    );
  } catch (error) {
    if (mark) await putBack(accountId, mark, asked);
    throw error;
  }
}

/** Leave the rest to the worker after this long. Someone is waiting. */
const PUT_BACK_MS = 20_000;

/**
 * The switch failed. Posts Zernio was not asked about are as they were. The
 * others go through the worker's check at once. If this does not finish, the
 * marks are still there and the worker does it.
 */
async function putBack(accountId: string, mark: Date, asked: string[]) {
  const until = Date.now() + PUT_BACK_MS;
  try {
    const marked = await prisma.scheduledPostTarget.findMany({
      where: { socialAccountId: accountId, switchStartedAt: mark },
      include: { post: { select: { revision: true, scheduledAt: true } } },
    });
    for (const target of marked) {
      const touched = asked.includes(target.id);
      const { count } = await prisma.scheduledPostTarget.updateMany({
        where: { id: target.id, switchStartedAt: mark, leaseToken: null },
        data: touched
          ? { nextAttemptAt: new Date() }
          : { switchStartedAt: null, nextAttemptAt: target.post.scheduledAt },
      });
      if (count && touched && Date.now() < until)
        await processPostJob("publish", {
          targetId: target.id,
          postId: target.postId,
          revision: target.post.revision,
        });
    }
  } catch {
    console.error("[Switch] The post worker will put back the posts of account", accountId);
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

/**
 * The account's name if it already runs through this provider. Two logins, or
 * two clicks, can overlap: the later one then has nothing left to do, whatever
 * it stopped at, and must not report that the account was not switched. A
 * switch that is still running is waited for.
 */
export async function alreadyOn(provider: "META" | "ZERNIO", workspaceId: string, accountId: string) {
  for (let last = false; ; last = true) {
    const account = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "SocialAccount" WHERE id = ${accountId} FOR SHARE`;
        return tx.socialAccount.findFirst({ where: { id: accountId, workspaceId } });
      },
      { timeout: 190_000 }
    );
    if (account?.provider === provider) return account.username;
    if (last || !account) return null;
    // Between saving its marks and locking the account, a switch holds no lock.
    const starting = await prisma.scheduledPostTarget.count({
      where: { socialAccountId: accountId, switchStartedAt: { gt: new Date(Date.now() - 5_000) } },
    });
    if (!starting) return null;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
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
  const personIdsMatch = await createInstagramContext(account)
    .then((zernio) => samePersonIds(account.platformUserId, zernio, context))
    .catch(() => null);

  await move({
    accountId,
    workspaceId,
    from: "ZERNIO",
    to: "META",
    movePosts,
    // Never taken back if the switch then fails. Another login may have moved
    // the account and need it, and events for an account that is not on Meta
    // are ignored.
    prepare: async () => {
      try {
        await subscribeUnifiedAccount(shared.id, connection.accessToken);
      } catch {
        throw new SwitchError("subscribe");
      }
    },
    // The Zernio IDs stay: they are the way back, and let taps on buttons
    // in DMs that Zernio sent still be recognised.
    data: {
      ...unifiedAccountData(connection, shared),
      webhookSubscribed: true,
      ...(personIdsMatch === null ? {} : { personIdsMatch }),
    },
  });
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

  const personIdsMatch = await Promise.all([createInstagramContext(target), createInstagramContext(account)])
    .then(([zernio, meta]) => samePersonIds(account.platformUserId, zernio, meta))
    .catch(() => null);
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
      ...(personIdsMatch === null ? {} : { personIdsMatch }),
      // `metaLogin` stays, so taps on buttons in DMs sent through Meta are
      // still recognised. The subscription at Meta stays for the same reason.
    },
  });
  return remote.username;
}
