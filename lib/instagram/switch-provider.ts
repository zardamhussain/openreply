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
import type { SocialAccount } from "@/app/generated/prisma/client";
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
import { idAtZernio, ownIds, whereAnyId } from "./account-ids";
import { createInstagramContext, getUserInfo, type InstagramContext } from "./provider";
import { samePersonIds } from "./compare-people";
import { comparePosts, professionalIdOf, readAtZernio } from "./same-account";
import { checkCommentNumbers, findPosts, watchedPosts } from "./switch-checks";
import { SwitchError } from "./switch-error";
import { MAX_POSTS_TO_MOVE, planPosts, type SwitchPlan } from "./switch-posts";

export { SwitchError };

/** What the checks found. Goes to the log and the account's history: IDs and counts only. */
type Facts = {
  /** How it was proven that both sides mean one account. */
  proof?: "account ID" | "posts";
  zernioUserId: string;
  instagramId?: string;
  campaignPosts?: number;
  /** Campaign posts that have another ID on the new side. */
  renumberedPosts?: number;
  /** "none": no answered comment is left to compare. */
  comments?: "same" | "none";
  personIds?: "same" | "different" | "not compared";
};

const describePersonIds = (match: boolean | null) =>
  match === null ? "not compared" : match ? "same" : "different";

/** Run a switch, and record what it found, also when it is refused. */
async function recorded<T>(
  { workspaceId, accountId, to, facts }: { workspaceId: string; accountId: string; to: Move["to"]; facts: Facts },
  run: () => Promise<T>
): Promise<T> {
  const name = to === "META" ? "Meta" : "Zernio";
  try {
    const result = await run();
    console.info(`[Switch] Account ${accountId} moved to ${name}:`, JSON.stringify(facts));
    return result;
  } catch (error) {
    const reason = error instanceof SwitchError ? error.reason : "unexpected";
    console.warn(`[Switch] Account ${accountId} not moved to ${name}: ${reason}`, JSON.stringify(facts));
    await prisma.operationalEvent
      .create({
        data: {
          workspaceId,
          source: "SYSTEM",
          level: "WARNING",
          message: `Instagram account not switched to ${name}`,
          payload: { socialAccountId: accountId, reason, ...facts },
        },
      })
      .catch(() => {});
    throw error;
  }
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
  facts: Facts;
  /** Campaign posts by their old ID, with the one they have on the new side. */
  newPostIds: Map<string, string>;
  checkedPosts: Set<string>;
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

/** Campaigns, and posts that will start one, follow their post to its new ID. */
async function renumberPosts(tx: Prisma.TransactionClient, accountId: string, checked: Set<string>, newIds: Move["newPostIds"]) {
  // A campaign was added or changed after the check.
  for (const id of (await watchedPosts(accountId, tx)).keys())
    if (!checked.has(id)) throw new SwitchError("changed");
  for (const [before, after] of newIds) {
    await tx.automation.updateMany({ where: { socialAccountId: accountId, postId: before }, data: { postId: after } });
    await tx.scheduledPostTarget.updateMany({
      where: { socialAccountId: accountId, nativePostId: before },
      data: { nativePostId: after },
    });
  }
}

async function moveOnce(options: Move) {
  const { accountId, workspaceId, to, data, prepare, facts, newPostIds, checkedPosts } = options;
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
        await renumberPosts(tx, accountId, checkedPosts, newPostIds);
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
              ...facts,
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
      // Another row got one of the account's IDs since that was checked.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
        throw new SwitchError("already_connected");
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

/** The account must not be in OpenReply a second time, in any workspace. */
async function refuseSecondCopy(accountId: string, ids: string[]) {
  const other = await prisma.socialAccount.findFirst({
    where: { platform: "INSTAGRAM", id: { not: accountId }, ...whereAnyId(ids) },
    select: { id: true },
  });
  if (other) throw new SwitchError("already_connected");
}

/** Which of the accounts shared at Meta could be this one, by Meta's ID for it. */
async function findShared(account: SocialAccount, connection: UnifiedConnection) {
  let remote: Awaited<ReturnType<typeof readAtZernio>> = null;
  try {
    remote = await readAtZernio(account);
  } catch {
    // An ID stored earlier is proof enough.
    if (!account.instagramId) throw new SwitchError("zernio_unreachable");
  }
  if (!remote && !account.instagramId) throw new SwitchError("not_in_zernio");
  const instagramId = professionalIdOf(account, remote);
  const named = connection.accounts.find(
    (a) => a.username.toLowerCase() === (remote?.username ?? account.username).toLowerCase()
  );
  if (instagramId === "mismatch") throw new SwitchError("id_mismatch");
  // Zernio did not say. The name only picks the account to compare posts with.
  const shared = instagramId ? connection.accounts.find((a) => a.id === instagramId) : named;
  if (shared) return { shared, proven: Boolean(instagramId) };
  if (named) throw new SwitchError("id_mismatch");
  throw new SwitchError("wrong_account", connection.accounts.map((a) => `@${a.username}`));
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
  const facts: Facts = { zernioUserId: idAtZernio(account) };

  return recorded({ workspaceId, accountId, to: "META", facts }, async () => {
    const { shared, proven } = await findShared(account, connection);
    facts.instagramId = shared.id;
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
    if (profile.id !== shared.id) throw new SwitchError("id_mismatch");
    if (!proven) {
      const posts = await comparePosts(account, shared, context);
      if (posts !== "same") throw new SwitchError(posts === "different" ? "id_mismatch" : "not_proven");
    }
    facts.proof = proven ? "account ID" : "posts";
    await refuseSecondCopy(accountId, [shared.id]);
    if ((await messagesAllowed(credential)) === false) throw new SwitchError("messages_off");

    const zernio = await createInstagramContext(account).catch(() => null);
    const sides = { accountId, instagramId: shared.id, from: zernio, to: context };
    const posts = await findPosts(sides);
    facts.campaignPosts = posts.checked.size;
    facts.renumberedPosts = posts.moved.size;
    facts.comments = await checkCommentNumbers(sides, posts.moved);
    refuse(await planPosts(prisma, accountId, "META"), movePosts);
    const personIdsMatch =
      zernio &&
      (await samePersonIds(
        { ids: [...ownIds(account), shared.id], username: account.username, instagramId: shared.id },
        zernio,
        context
      ));
    facts.personIds = describePersonIds(personIdsMatch);

    await move({
      accountId,
      workspaceId,
      from: "ZERNIO",
      to: "META",
      movePosts,
      facts,
      newPostIds: posts.moved,
      checkedPosts: posts.checked,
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
        platformUserId: shared.id,
        instagramId: shared.id,
        zernioUserId: idAtZernio(account),
        webhookSubscribed: true,
        ...(personIdsMatch === null ? {} : { personIdsMatch }),
      },
    });
    return account.username;
  });
}

/** The account in one of the workspace's Zernio connections, the last one first. */
async function findInZernio(workspaceId: string, account: SocialAccount) {
  const connections = await prisma.zernioConnection.findMany({
    where: { workspaceId, profileId: { not: null }, webhookId: { not: null } },
    orderBy: { createdAt: "asc" },
  });
  connections.sort(
    (a, b) => Number(b.id === account.zernioConnectionId) - Number(a.id === account.zernioConnectionId)
  );
  const instagramId = account.instagramId ?? account.platformUserId;
  let unreachable = false;
  for (const connection of connections) {
    const apiKey = decryptToken(connection.apiKey);
    try {
      const remote = (await listInstagramAccounts({ apiKey, profileId: connection.profileId! })).find((a) =>
        // Zernio's own ID counts only while Zernio does not name another account.
        a.instagramId ? a.instagramId === instagramId : a.platformUserId === idAtZernio(account)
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
  const instagramId = account.instagramId ?? account.platformUserId;
  const facts: Facts = { zernioUserId: idAtZernio(account), instagramId };

  return recorded({ workspaceId, accountId, to: "ZERNIO", facts }, async () => {
    const { connection, apiKey, remote } = await findInZernio(workspaceId, account);
    facts.proof = "account ID";
    facts.zernioUserId = remote.platformUserId;
    await refuseSecondCopy(accountId, [remote.platformUserId, instagramId]);
    const target = {
      ...account,
      provider: "ZERNIO" as const,
      platformUserId: remote.platformUserId,
      zernioAccountId: remote.id,
      zernioConnectionId: connection.id,
    };
    const meta = await createInstagramContext(account).catch(() => null);
    let posts: Awaited<ReturnType<typeof findPosts>>;
    let zernio: InstagramContext;
    try {
      await validatePublishingCapability({ account: target, platform: "INSTAGRAM" });
      zernio = await createInstagramContext(target);
      const sides = { accountId, instagramId, from: meta, to: zernio };
      posts = await findPosts(sides);
      facts.campaignPosts = posts.checked.size;
      facts.renumberedPosts = posts.moved.size;
      facts.comments = await checkCommentNumbers(sides, posts.moved);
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

    const personIdsMatch =
      meta &&
      (await samePersonIds(
        { ids: [...ownIds(account), remote.platformUserId], username: account.username, instagramId },
        zernio,
        meta
      ));
    facts.personIds = describePersonIds(personIdsMatch);
    await move({
      accountId,
      workspaceId,
      from: "META",
      to: "ZERNIO",
      movePosts: false,
      facts,
      newPostIds: posts.moved,
      checkedPosts: posts.checked,
      data: {
        provider: "ZERNIO",
        platformUserId: remote.platformUserId,
        zernioUserId: remote.platformUserId,
        instagramId,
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
  });
}
