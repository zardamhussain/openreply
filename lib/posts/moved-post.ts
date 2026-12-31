/**
 * A post that a switch between Zernio and Meta was moving, and that has to be
 * looked at before anything else happens to it.
 *
 * The switch sets `switchStartedAt` before its first request to Zernio. If the
 * switch finishes, the mark is gone. If it fails, or its process stops, the
 * mark is still there and the post worker comes here: Zernio is asked where
 * the post stands, and only a draft is put back on the schedule.
 */
import { Prisma } from "@/app/generated/prisma/client";
import type { ScheduledPostTarget, SocialAccount } from "@/app/generated/prisma/client";
import { readRemoteSchedule, restoreRemoteSchedule } from "@/lib/scheduler/provider";

/**
 * How long a request that got no answer could still change the post at Zernio.
 * Longer than a switch can run (3 minutes) plus its last request (1 minute).
 * Until then "scheduled" is not yet a final answer.
 */
export const SETTLE_MS = 6 * 60_000;

const release = { leaseToken: null, leaseUntil: null };

/** Hand the post to Zernio as a new one. Its draft there stays a draft. */
export const handOverAgain = {
  status: "SCHEDULED",
  providerPostId: null,
  zernioDraftId: null,
  containerId: null,
  providerState: Prisma.DbNull,
  publicationGeneration: { increment: 1 },
  attempts: 0,
  nextAttemptAt: null,
  lastError: null,
  lastErrorCode: null,
} satisfies Prisma.ScheduledPostTargetUpdateManyMutationInput;

export async function settleMovedPost({
  target,
  update,
  retryAt,
}: {
  target: ScheduledPostTarget & {
    post: { scheduledAt: Date | null };
    socialAccount: SocialAccount | null;
  };
  /** Writes only while the caller still holds the post. */
  update: (
    data: Prisma.ScheduledPostTargetUpdateManyMutationInput,
    message?: string,
  ) => Promise<boolean>;
  retryAt: Date;
}) {
  const { socialAccount: account, post } = target;
  const remoteId = target.providerPostId!;
  const now = Date.now();
  const settled = (checkAt = new Date()) =>
    update({
      ...release,
      switchStartedAt: null,
      zernioDraftId: null,
      attempts: 0,
      nextAttemptAt: checkAt,
    });
  // The publishing step explains what to do about a changed account.
  if (!account || account.provider !== "ZERNIO") return settled();
  const startOver = () =>
    update(
      { ...release, ...handOverAgain, switchStartedAt: new Date() },
      "Post handed to Zernio again after a switch",
    );

  try {
    const { state, ours } = await readRemoteSchedule(account, remoteId);
    if (state === "draft") {
      if (!ours || !post.scheduledAt) return startOver();
      // From the next request on it may be scheduled again, so the waiting
      // time starts anew, and is saved first.
      if (!(await update({ switchStartedAt: new Date() }))) return;
      if (!(await restoreRemoteSchedule(account, remoteId, post.scheduledAt)))
        return startOver();
      return update(
        { ...release, attempts: 0, lastError: null, nextAttemptAt: new Date(Date.now() + SETTLE_MS) },
        "Post put back on Zernio's schedule",
      );
    }
    // It was a confirmed draft when it moved to Meta, so it was never published.
    if (state === "gone" && target.zernioDraftId) return startOver();
    const finalAt = target.switchStartedAt!.getTime() + SETTLE_MS;
    if (state !== "scheduled") return settled();
    if (finalAt > now)
      return update({ ...release, attempts: 0, nextAttemptAt: new Date(finalAt) });
    return settled(post.scheduledAt ?? undefined);
  } catch {
    return update({ ...release, attempts: target.attempts + 1, nextAttemptAt: retryAt });
  }
}
