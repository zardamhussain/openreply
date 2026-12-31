import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import { prisma } from "@/lib/db/client";
import type {
  Prisma,
  ScheduledPostTarget,
} from "@/app/generated/prisma/client";
import { getRedisConnection } from "@/lib/queue/client";
import { NOT_PUBLISHED } from "./editable";
import { heldUp, HELD_UP_EVENT, isTooLate, SETTLE_MS, settleMovedPost } from "./moved-post";
import { activatePublishedTarget, recoverPublishedComments } from "./activate";
import {
  getPostQueue,
  POST_QUEUE,
  SCHEDULER_HEARTBEAT,
  type PostJob,
  type PostTask,
} from "./jobs";
import {
  preparePublication,
  checkPreparation,
  publishPrepared,
  verifyPublication,
  isMissingAtZernio,
  resolveUnknownPublication,
  PublicationCancelledError,
  PublicationDuplicateError,
  PublicationRejectedError,
  PublicationFailedError,
  PublicationRateLimitError,
} from "@/lib/scheduler/provider";

const leaseMs = 5 * 60_000;
const retryLimit = 8;
const pollMs = 30_000;
// About 10 minutes: a post that a switch was moving is kept close to its time.
const movedBackoffLimit = 7;
const after = (ms: number) => new Date(Date.now() + ms);
const release = { leaseToken: null, leaseUntil: null };
function backoff(attempt: number) {
  return after(
    Math.min(3_600_000, 5_000 * 2 ** Math.min(attempt, 10)) *
      (1 + Math.random() / 4),
  );
}

function taskFor(
  target: Pick<
    ScheduledPostTarget,
    "status" | "campaignStatus" | "commentsRecoveredAt" | "nextAttemptAt"
  >,
): PostTask | null {
  if (target.status === "PUBLISHED") {
    if (
      ["PENDING", "RETRY_PENDING", "ACTIVATING"].includes(target.campaignStatus)
    )
      return "activate";
    if (target.campaignStatus === "ACTIVE" && !target.commentsRecoveredAt)
      return "recover";
    return null;
  }
  if (target.status === "PUBLICATION_UNKNOWN" && !target.nextAttemptAt)
    return null;
  return [
    "SCHEDULED",
    "RETRY_PENDING",
    "PREPARING",
    "PUBLISHING",
    "PUBLICATION_UNKNOWN",
  ].includes(target.status)
    ? "publish"
    : null;
}

function dueAt(
  target: Pick<ScheduledPostTarget, "status" | "provider" | "nextAttemptAt">,
  scheduledAt: Date | null,
) {
  if (target.status === "SCHEDULED")
    return target.provider === "ZERNIO" ? 0 : (scheduledAt?.getTime() ?? 0);
  return target.nextAttemptAt?.getTime() ?? 0;
}

async function claim(job: PostJob, task: PostTask) {
  const token = randomUUID();
  return prisma.$transaction(async (tx) => {
    // The API locks this same parent before rescheduling, replacing or cancelling targets.
    await tx.$queryRaw`SELECT id FROM "ScheduledPost" WHERE id = ${job.postId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "ScheduledPostTarget" WHERE id = ${job.targetId} AND "postId" = ${job.postId} FOR UPDATE`;
    const target = await tx.scheduledPostTarget.findUnique({
      where: { id: job.targetId },
      include: {
        post: { include: { media: { orderBy: { position: "asc" } } } },
        socialAccount: true,
      },
    });
    if (
      !target ||
      target.postId !== job.postId ||
      target.post.revision !== job.revision ||
      target.post.cancelledAt ||
      taskFor(target) !== task ||
      dueAt(target, target.post.scheduledAt) > Date.now() ||
      (target.leaseUntil && target.leaseUntil.getTime() > Date.now())
    )
      return null;
    // Interrupted while it was moved between Zernio and Meta. Where it stands
    // has to be read at Zernio first, so its status stays as it is.
    const moved =
      task === "publish" && !!target.switchStartedAt && !!target.providerPostId;
    const verifyOnly =
      target.status === "PUBLISHING" ||
      target.status === "PUBLICATION_UNKNOWN" ||
      !!target.providerPostId;
    const data: Prisma.ScheduledPostTargetUpdateInput = {
      leaseToken: token,
      leaseUntil: after(leaseMs),
    };
    if (task === "publish" && !moved)
      Object.assign(data, {
        status: verifyOnly ? "PUBLISHING" : "PREPARING",
        lastAttemptAt: new Date(),
      });
    if (task === "activate")
      Object.assign(data, {
        campaignStatus: "ACTIVATING",
        campaignAttempts: { increment: 1 },
      });
    await tx.scheduledPostTarget.update({ where: { id: target.id }, data });
    if (task !== "recover" && !moved)
      await tx.operationalEvent.create({
        data: {
          source: "WORKER",
          workspaceId: target.post.workspaceId,
          message:
            task === "activate"
              ? "Campaign activation started"
              : verifyOnly
                ? "Publication reconciliation started"
                : "Publication preparation started",
          payload: {
            postId: job.postId,
            targetId: job.targetId,
            revision: job.revision,
          },
        },
      });
    return { target, token, verifyOnly, moved };
  });
}

export async function processPostJob(task: PostTask, job: PostJob) {
  const claimResult = await claim(job, task);
  if (!claimResult) return;
  const { target, token, verifyOnly, moved } = claimResult;
  const where = { id: job.targetId, leaseToken: token };
  // An expired owner must never advance to an external write after another worker took over.
  const update = async (
    data: Prisma.ScheduledPostTargetUpdateManyMutationInput,
    message?: string,
    guard?: Prisma.ScheduledPostTargetWhereInput,
  ) =>
    prisma.$transaction(async (tx) => {
      const result = await tx.scheduledPostTarget.updateMany({
        where: { ...where, ...guard },
        data,
      });
      if (result.count && message)
        await tx.operationalEvent.create({
          data: {
            workspaceId: target.post.workspaceId,
            source: "WORKER",
            message,
            payload: {
              targetId: job.targetId,
              postId: job.postId,
              revision: job.revision,
            },
          },
        });
      return result.count > 0;
    });
  if (moved) {
    await settleMovedPost({ target, update, retryAt: backoff(Math.min(target.attempts, movedBackoffLimit)) });
    return;
  }
  /** Handed to Zernio by a switch, and Zernio has not confirmed it yet. */
  const handingOver = !!target.switchStartedAt && target.provider === "ZERNIO";
  /** Not sent any more. It only has to be certain that Zernio never got it. */
  const tooLate = handingOver && isTooLate(target.post.scheduledAt);
  let fenced = verifyOnly;
  let remoteId = target.providerPostId;
  let submitting = false;
  const attempt = target.attempts + 1;
  try {
    if (task === "activate") {
      await activatePublishedTarget(target.id);
      await update({ ...release, nextAttemptAt: null, campaignError: null });
      return;
    }
    if (task === "recover") {
      await recoverPublishedComments(target.id);
      await update({ ...release, nextAttemptAt: null });
      return;
    }
    const { socialAccount: account, post } = target;
    if (
      !account ||
      post.workspaceId !== account.workspaceId ||
      target.provider !== account.provider ||
      target.platform !== account.platform
    ) {
      await update(
        {
          ...release,
          status: fenced ? "PUBLICATION_UNKNOWN" : "FAILED",
          switchStartedAt: null,
          lastErrorCode: "ACCOUNT_CHANGED",
          lastError:
            "The connected account changed. Check the original account before retrying.",
          nextAttemptAt: null,
        },
        "Publishing account changed",
      );
      return;
    }
    const input = {
      account,
      platform: target.platform,
      caption: target.caption ?? post.caption,
      media: post.media,
      operationId: `${target.id}-${job.revision}-${target.publicationGeneration}`,
      scheduledAt: post.scheduledAt,
      aiGenerated: post.aiGenerated,
      collaborators: target.collaborators,
      trialGraduationStrategy:
        target.trialGraduationStrategy === "MANUAL"
          ? ("MANUAL" as const)
          : target.trialGraduationStrategy === "SS_PERFORMANCE"
            ? ("SS_PERFORMANCE" as const)
            : null,
      video: {
        title: target.videoTitle,
        visibility: target.videoVisibility,
        categoryId: target.videoCategoryId,
        madeForKids: target.videoMadeForKids,
        syntheticMedia: target.videoSyntheticMedia,
      },
    };
    if (!verifyOnly && !tooLate) {
      const children = Array.isArray(target.providerState)
        ? target.providerState.filter(
            (id): id is string => typeof id === "string",
          )
        : [];
      const container =
        target.containerId ??
        (await preparePublication(input, children, async (ids) => {
          if (
            !(await update({ providerState: ids, leaseUntil: after(leaseMs) }))
          )
            throw new Error("Publishing lease expired");
        }));
      if (
        !(await update({ containerId: container, leaseUntil: after(leaseMs) }))
      )
        return;
      if (!(await checkPreparation(input, container))) {
        // Processing is normal for video. Bound waiting even when the provider never terminates it.
        if (attempt >= 120) throw new Error("Processing deadline exceeded");
        await update({
          ...release,
          attempts: attempt,
          nextAttemptAt: after(pollMs),
          status: "PREPARING",
        });
        return;
      }
      if (
        !(await update(
          { status: "PUBLISHING", leaseUntil: after(leaseMs) },
          "Publication submitted",
          {
            socialAccount: {
              id: account.id,
              workspaceId: post.workspaceId,
              provider: target.provider,
              platform: target.platform,
            },
          },
        ))
      )
        return;
      fenced = true;
      submitting = true;
      remoteId = (await publishPrepared(input, container)).remotePostId;
      submitting = false;
      if (!(await update({ providerPostId: remoteId, attempts: 0, switchStartedAt: null }))) return;
    } else if (!remoteId) {
      remoteId =
        (await resolveUnknownPublication(input, target.containerId ?? ""))
          ?.remotePostId ?? null;
      if (remoteId && !(await update({ providerPostId: remoteId, switchStartedAt: null }))) return;
    }
    if (!remoteId && handingOver && (await isMissingAtZernio(input))) {
      if (tooLate) {
        // An earlier request could still reach Zernio for a while.
        const quiet = !target.lastAttemptAt || target.lastAttemptAt.getTime() + SETTLE_MS <= Date.now();
        await update(
          quiet
            ? { ...release, ...heldUp }
            : { ...release, status: "PUBLICATION_UNKNOWN", nextAttemptAt: after(SETTLE_MS) },
          quiet ? HELD_UP_EVENT : undefined,
        );
        return;
      }
      // Zernio never got it. The operation ID stays the same, so if an earlier
      // request is still on its way, Zernio returns that post, not a second.
      await update(
        {
          ...release,
          status: "RETRY_PENDING",
          attempts: attempt,
          nextAttemptAt: after(5_000),
        },
        "Post handed to Zernio again",
      );
      return;
    }
    if (!remoteId) {
      await update(
        {
          ...release,
          status: "PUBLICATION_UNKNOWN",
          lastError:
            "Publication could not be confirmed. Check the connected account.",
          attempts: attempt,
          nextAttemptAt: attempt < retryLimit || handingOver ? backoff(attempt) : null,
        },
        "Publication outcome unknown",
      );
      return;
    }
    const verified = await verifyPublication(input, remoteId);
    if (!verified) {
      const future =
        post.scheduledAt && post.scheduledAt.getTime() > Date.now();
      const exhausted = !future && attempt >= 120;
      await update({
        ...release,
        status: exhausted ? "PUBLICATION_UNKNOWN" : "PUBLISHING",
        attempts: future ? 0 : attempt,
        nextAttemptAt: exhausted
          ? null
          : future
            ? post.scheduledAt
            : after(pollMs),
        lastError: exhausted
          ? "The provider has not confirmed publication. Check the connected account."
          : null,
      });
      return;
    }
    await update(
      {
        ...release,
        status: "PUBLISHED",
        nativePostId: verified.nativePostId,
        publishedAt: verified.publishedAt ?? new Date(),
        postUrl: verified.permalink,
        nextAttemptAt: null,
        lastError: null,
        lastErrorCode: null,
      },
      "Publication confirmed",
    );
  } catch (error) {
    if (task === "activate") {
      const attempts = target.campaignAttempts + 1;
      await update(
        {
          ...release,
          campaignStatus: attempts >= retryLimit ? "FAILED" : "RETRY_PENDING",
          nextAttemptAt: attempts >= retryLimit ? null : backoff(attempts),
          campaignError:
            "Campaign activation failed. Check the campaign configuration and retry.",
        },
        "Campaign activation failed",
        { campaignStatus: "ACTIVATING" },
      );
      return;
    }
    if (task === "recover") {
      await update(
        { ...release, nextAttemptAt: after(5 * 60_000) },
        "Early comment recovery deferred",
      );
      return;
    }
    const cancelled = error instanceof PublicationCancelledError;
    const rejected =
      error instanceof PublicationFailedError ||
      (error instanceof PublicationRejectedError && (!fenced || submitting));
    if (submitting && error instanceof PublicationRateLimitError)
      fenced = false;
    const retryAt = backoff(handingOver ? Math.min(attempt, movedBackoffLimit) : attempt);
    const retryDelay =
      error instanceof Error && "retryAfterMs" in error
        ? error.retryAfterMs
        : undefined;
    if (typeof retryDelay === "number" && Number.isFinite(retryDelay)) {
      retryAt.setTime(Math.max(retryAt.getTime(), Date.now() + retryDelay));
    }
    // A post that a switch moved is not given up while Zernio is unreachable.
    const exhausted = attempt >= retryLimit && !handingOver;
    const status = cancelled
      ? "CANCELLED"
      : rejected
        ? "FAILED"
        : fenced
          ? "PUBLICATION_UNKNOWN"
          : exhausted
            ? "FAILED"
            : "RETRY_PENDING";
    await update(
      {
        ...release,
        status,
        attempts: attempt,
        ...(remoteId ? { providerPostId: remoteId } : {}),
        lastErrorCode: error instanceof PublicationDuplicateError ? NOT_PUBLISHED.duplicate : status,
        ...(cancelled || rejected ? { switchStartedAt: null } : {}),
        nextAttemptAt: cancelled || rejected || exhausted ? null : retryAt,
        lastError: cancelled
          ? "The provider cancelled the post."
          : rejected && error instanceof PublicationRejectedError
            ? error.message
            : fenced
              ? "Publication could not be verified. Reconciliation will check the provider."
              : "Preparation failed. Check the account connection and uploaded media.",
      },
      "Publishing attempt requires attention",
    );
  }
}

export async function reconcilePostJobs() {
  const horizon = after(60 * 60_000);
  let cursor: string | undefined;
  do {
    const rows = await prisma.scheduledPostTarget.findMany({
      where: {
        ...(cursor ? { id: { gt: cursor } } : {}),
        OR: [
          {
            status: "SCHEDULED",
            OR: [
              { provider: "ZERNIO" },
              { post: { scheduledAt: { lte: horizon } } },
            ],
          },
          { status: { in: ["PREPARING", "RETRY_PENDING", "PUBLISHING"] } },
          { status: "PUBLICATION_UNKNOWN", nextAttemptAt: { lte: horizon } },
          {
            status: "PUBLISHED",
            campaignStatus: {
              in: ["PENDING", "ACTIVATING", "RETRY_PENDING", "ACTIVE"],
            },
            commentsRecoveredAt: null,
          },
        ],
        post: { cancelledAt: null },
        AND: [
          { OR: [{ leaseUntil: null }, { leaseUntil: { lte: new Date() } }] },
          {
            OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: horizon } }],
          },
        ],
      },
      select: {
        id: true,
        status: true,
        provider: true,
        nextAttemptAt: true,
        campaignStatus: true,
        commentsRecoveredAt: true,
        postId: true,
        post: { select: { revision: true, scheduledAt: true } },
      },
      orderBy: { id: "asc" },
      take: 250,
    });
    const jobs = rows.flatMap((row) => {
      const task = taskFor(row);
      const due = dueAt(row, row.post.scheduledAt);
      if (!task || due > horizon.getTime()) return [];
      return [
        {
          name: task,
          data: {
            targetId: row.id,
            postId: row.postId,
            revision: row.post.revision,
          },
          opts: {
            jobId: `${task}-${row.id}-${row.post.revision}-${due}`,
            delay: Math.max(0, due - Date.now()),
          },
        },
      ];
    });
    if (jobs.length) await getPostQueue().addBulk(jobs);
    cursor = rows.length === 250 ? rows[rows.length - 1].id : undefined;
  } while (cursor);
  await getRedisConnection().set(
    SCHEDULER_HEARTBEAT,
    new Date().toISOString(),
    "EX",
    180,
  );
}

export function startPostWorker() {
  const worker = new Worker<PostJob>(
    POST_QUEUE,
    (job) => processPostJob(job.name as PostTask, job.data),
    {
      connection: getRedisConnection(),
      concurrency: 4,
    },
  );
  worker.on("error", () =>
    console.error("[Post Scheduler] Queue connection error"),
  );
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      await reconcilePostJobs();
    } catch {
      console.error("[Post Scheduler] Reconciliation failed");
    } finally {
      running = false;
    }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), 15_000);
  return {
    close: async () => {
      clearInterval(timer);
      await worker.close();
    },
  };
}
