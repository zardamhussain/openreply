/**
 * A post that a switch between Zernio and Meta was moving, and that has to be
 * looked at before anything else happens to it.
 *
 * The switch sets `switchStartedAt` before its first request to Zernio. If the
 * switch finishes, the mark is gone. If it fails, or its process stops, the
 * mark is still there and the post worker comes here: Zernio is asked where
 * the post stands, and only a draft is put back on the schedule.
 *
 * A post is created anew, or given up, only when it is certain that it did not
 * go out and that no earlier request can still publish it.
 */
import { Prisma } from "@/app/generated/prisma/client";
import type { ScheduledPostTarget, SocialAccount } from "@/app/generated/prisma/client";
import { NOT_PUBLISHED } from "./editable";
import { readRemoteSchedule, restoreRemoteSchedule } from "@/lib/scheduler/provider";

/**
 * How long a request that got no answer could still change the post at Zernio.
 * Longer than a switch can run (3 minutes) plus its last request (1 minute).
 * Until then "scheduled" is not yet a final answer.
 */
export const SETTLE_MS = 6 * 60_000;

/**
 * How long after its time a held-up post is still published without asking.
 * Other posts are tried 8 times, for about 25 minutes, and then wait for
 * "Retry publishing". This is the same rule for posts a switch held up.
 */
export const LATE_MS = 30 * 60_000;

/** `lastErrorCode` while a request to schedule a draft again has no answer. */
const RESTORING = "RESTORING";

/** Zernio may still act on a request to schedule this post again. */
export function mayStillBeRestored(
  target: Pick<ScheduledPostTarget, "lastErrorCode" | "switchStartedAt">,
) {
  return (
    target.lastErrorCode === RESTORING &&
    !!target.switchStartedAt &&
    target.switchStartedAt.getTime() + SETTLE_MS > Date.now()
  );
}

export function isTooLate(scheduledAt: Date | null) {
  return !!scheduledAt && scheduledAt.getTime() + LATE_MS < Date.now();
}

/** Only for a post that is not out and that no request can publish any more. */
export const heldUp = {
  status: "FAILED",
  providerPostId: null,
  zernioDraftId: null,
  containerId: null,
  switchStartedAt: null,
  nextAttemptAt: null,
  lastErrorCode: NOT_PUBLISHED.late,
  lastError:
    "This post was held up while its account was being switched, and it is now more than 30 minutes late. It was not published. Choose a new time, cancel it, or press Retry publishing to send it now.",
} satisfies Prisma.ScheduledPostTargetUpdateManyMutationInput;
export const HELD_UP_EVENT = "Post not published, because a switch held it up past its time";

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
  const settled = (checkAt = new Date()) =>
    update({
      ...release,
      switchStartedAt: null,
      zernioDraftId: null,
      attempts: 0,
      nextAttemptAt: checkAt,
      lastError: null,
      lastErrorCode: null,
    });
  // The publishing step explains what to do about a changed account.
  if (!account || account.provider !== "ZERNIO") return settled();

  const pending = mayStillBeRestored(target);
  let changedAt = target.switchStartedAt!.getTime();
  /** The post was read as a draft, or is gone. */
  const notPublished = (next: "again" | "stop") => {
    if (pending)
      // An earlier request to schedule it may still land. Look again when it cannot.
      return update({ ...release, attempts: 0, lastError: null, nextAttemptAt: new Date(changedAt + SETTLE_MS) });
    return next === "stop"
      ? update({ ...release, ...heldUp }, HELD_UP_EVENT)
      : update(
          { ...release, ...handOverAgain, switchStartedAt: new Date() },
          "Post handed to Zernio again after a switch",
        );
  };

  try {
    let { state, ours } = await readRemoteSchedule(account, remoteId);
    const late = isTooLate(post.scheduledAt);
    if (state === "draft") {
      if (late) return notPublished("stop");
      if (!ours || !post.scheduledAt) return notPublished("again");
      // From the next request on it may be scheduled again, so the waiting
      // time starts anew, and is saved first.
      // It also no longer counts as a draft that was never published.
      const switchStartedAt = new Date();
      changedAt = switchStartedAt.getTime();
      if (!(await update({ switchStartedAt, lastErrorCode: RESTORING, zernioDraftId: null }))) return;
      if (await restoreRemoteSchedule(account, remoteId, post.scheduledAt))
        return update(
          {
            ...release,
            attempts: 0,
            lastError: null,
            // An earlier request without an answer is still out.
            ...(pending ? {} : { lastErrorCode: null }),
            nextAttemptAt: new Date(Date.now() + SETTLE_MS),
          },
          "Post put back on Zernio's schedule",
        );
      // Refused. It may be out already, so only Zernio can say what it is now.
      ({ state, ours } = await readRemoteSchedule(account, remoteId));
      if (state === "draft") return notPublished("again");
      if (state === "gone" && !pending) return notPublished("again");
    }
    // It was a confirmed draft when it moved to Meta, so it was never published.
    else if (state === "gone" && target.zernioDraftId)
      return notPublished(late ? "stop" : "again");
    if (state !== "scheduled") return settled();
    const finalAt = changedAt + SETTLE_MS;
    if (finalAt > Date.now())
      return update({ ...release, attempts: 0, lastError: null, nextAttemptAt: new Date(finalAt) });
    return settled(post.scheduledAt ?? undefined);
  } catch {
    return update({
      ...release,
      attempts: target.attempts + 1,
      nextAttemptAt: retryAt,
      lastError:
        "Zernio is not answering, so this post could not be checked after the account was switched. OpenReply keeps asking.",
    });
  }
}
