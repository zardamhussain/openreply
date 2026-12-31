import { ACCOUNT_IDS, ownIds } from "@/lib/instagram/account-ids";
import { prisma } from "@/lib/db/client";
import { createAutomationSchema, validatePendingCampaign } from "@/lib/campaigns/config";
import { createCampaign } from "@/lib/campaigns/create";
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { getDMQueue, THREADS_REPLY_JOB_NAME } from "@/lib/queue/client";
import { parseCommentEvents } from "@/lib/meta/webhook";
import { parseThreadsReplyEvents } from "@/lib/threads/webhook";
import { normalizeZernioThreadsEvent } from "@/lib/zernio/normalize-event";

/**
 * The publishing adapter verifies native post and author before writing
 * PUBLISHED. The account may have moved between Zernio and Meta since then.
 */
export async function activatePublishedTarget(targetId: string) {
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "ScheduledPostTarget" WHERE id = ${targetId} FOR UPDATE`;
    const target = await tx.scheduledPostTarget.findUnique({
      where: { id: targetId },
      include: {
        post: { select: { workspaceId: true } },
        socialAccount: { select: { workspaceId: true, platform: true } },
      },
    });
    if (!target || target.campaignStatus !== "ACTIVATING") return;
    if (target.status !== "PUBLISHED" || !target.nativePostId || !target.publishedAt ||
        !target.socialAccountId || !target.socialAccount ||
        target.socialAccount.workspaceId !== target.post.workspaceId ||
        target.socialAccount.platform !== target.platform) {
      throw new Error("Confirmed publication on the selected account is required.");
    }

    // A campaign needs a comment inbox, which YouTube does not have in OpenReply.
    if (target.platform === "YOUTUBE")
      throw new Error("YouTube has no comment campaigns.");
    const config = validatePendingCampaign(target.platform, target.campaignConfig);
    const data = createAutomationSchema.parse({ ...config, postId: target.nativePostId, postUrl: target.postUrl });
    const campaignId = target.campaignId ?? (await createCampaign(tx, target.post.workspaceId, target.socialAccountId, data)).id;
    await tx.scheduledPostTarget.update({
      where: { id: targetId },
      data: { campaignId, campaignStatus: "ACTIVE", activatedAt: new Date(), campaignError: null },
    });
    await tx.operationalEvent.create({ data: {
      workspaceId: target.post.workspaceId, source: "SYSTEM", level: "INFO",
      message: "Scheduled post campaign activated", payload: { targetId, postId: target.postId, campaignId },
    } });
  });
}

export async function recoverPublishedComments(targetId: string) {
  const target = await prisma.scheduledPostTarget.findFirst({
    where: { id: targetId, status: "PUBLISHED", campaignStatus: "ACTIVE", commentsRecoveredAt: null },
    include: {
      socialAccount: { select: { ...ACCOUNT_IDS, username: true, workspaceId: true, zernioAccountId: true } },
      campaign: { select: { isActive: true, postId: true, socialAccountId: true } },
      post: { select: { workspaceId: true, createdAt: true } },
    },
  });
  if (!target) return;
  if (target.socialAccount && target.socialAccountId && target.campaign?.isActive && target.nativePostId && target.activatedAt && target.publishedAt &&
      target.campaignId && target.campaign.postId === target.nativePostId &&
      target.socialAccountId === target.campaign.socialAccountId && target.socialAccount.workspaceId === target.post.workspaceId) {
    const queue = getDMQueue();
    const account = target.socialAccount;
    // Confirmation can lag publication. The exact native ID and account establish
    // ownership; creation of this scheduled post is a safe lower bound.
    const since = new Date(Math.max(target.post.createdAt.getTime(), Date.now() - 72 * 3600_000));
    let cursor: string | undefined;
    do {
      const rows = await prisma.webhookEvent.findMany({
        where: {
          workspaceId: target.post.workspaceId, object: target.platform.toLowerCase(),
          createdAt: { gte: since, lte: target.activatedAt },
        },
        orderBy: { id: "asc" }, take: 100, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true, payload: true },
      });
      for (const {payload} of rows) {
        if (target.platform === "INSTAGRAM") {
          const events = parseCommentEvents(payload as unknown as Parameters<typeof parseCommentEvents>[0]);
          for (const event of events) {
            if (!ownIds(account).includes(event.instagramAccountId) || event.mediaId !== target.nativePostId) continue;
            await queue.add("process-comment", {
              ...event, accountConnectionId: target.socialAccountId, campaignId: target.campaignId, source: "WEBHOOK",
            }, { jobId: `replay_${targetId}_${Buffer.from(event.commentId).toString("base64url")}` });
          }
        } else {
          const zernioReply = target.provider === "ZERNIO" && normalizeZernioThreadsEvent({ account, payload });
          const events = target.provider === "META" ? parseThreadsReplyEvents(payload)
            : zernioReply ? [{ ...zernioReply, threadsUserId: account.platformUserId }] : [];
          for (const event of events) {
            if (event.threadsUserId !== account.platformUserId || event.rootPostId !== target.nativePostId) continue;
            await queue.add(THREADS_REPLY_JOB_NAME, {
              ...event, accountConnectionId: target.socialAccountId, campaignId: target.campaignId,
            }, { jobId: `replay_${targetId}_${Buffer.from(event.replyId).toString("base64url")}` });
          }
        }
      }
      cursor = rows.length === 100 ? rows[rows.length - 1].id : undefined;
    } while (cursor);
    if (target.platform === "INSTAGRAM") await reconcileComments(target.campaignId);
  }
  await prisma.scheduledPostTarget.updateMany({
    where: { id: targetId, campaignStatus: "ACTIVE", commentsRecoveredAt: null },
    data: { commentsRecoveredAt: new Date() },
  });
}
