/**
 * What happens to an Instagram account's scheduled posts when the account
 * moves between Zernio and Meta.
 *
 * OpenReply gives Zernio a scheduled post right away, and Zernio publishes it
 * at its time. Through Meta, OpenReply publishes by itself when the time comes.
 * So a post waiting at Zernio has to be taken off its schedule first, or it
 * would go out twice.
 */
import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { validatePublicationContent } from "@/lib/scheduler/media";

/** A post due sooner than this could start publishing while it is moved. */
const MIN_LEAD_MS = 10 * 60_000;
/** Each post takes two Zernio requests out of 60 a minute. */
export const MAX_POSTS_TO_MOVE = 20;

const targetInclude = {
  post: { include: { media: { orderBy: { position: "asc" } } } },
} satisfies Prisma.ScheduledPostTargetInclude;
type Target = Prisma.ScheduledPostTargetGetPayload<{ include: typeof targetInclude }>;

export type PostRef = { id: string; caption: string; scheduledAt: Date | null };
export type SwitchPlan = {
  /** Never left OpenReply: they simply follow the account. */
  local: Target[];
  /** On Zernio's schedule: they have to be taken back first. */
  atZernio: Target[];
  /** Being published, due in a few minutes, or not settled after an earlier switch. */
  busy: Target[];
  /** Content the other connection cannot publish. */
  unsupported: Target[];
  /** Nobody knows whether these were published. They stay as they are. */
  unconfirmed: Target[];
};

function canPublish(target: Target, provider: "META" | "ZERNIO") {
  try {
    validatePublicationContent(
      target.platform,
      target.caption ?? target.post.caption,
      target.post.media,
      provider
    );
    return true;
  } catch {
    return false;
  }
}

export async function planPosts(
  db: Prisma.TransactionClient | typeof prisma,
  accountId: string,
  to: "META" | "ZERNIO",
  /** When this switch marked its posts. Another switch's posts have to wait. */
  mark: Date | null = null
): Promise<SwitchPlan> {
  const targets = await db.scheduledPostTarget.findMany({
    where: {
      socialAccountId: accountId,
      status: { notIn: ["PUBLISHED", "CANCELLED"] },
      post: { cancelledAt: null },
    },
    include: targetInclude,
    orderBy: [{ post: { scheduledAt: "asc" } }, { id: "asc" }],
  });
  const plan: SwitchPlan = { local: [], atZernio: [], busy: [], unsupported: [], unconfirmed: [] };
  const now = Date.now();
  for (const target of targets) {
    const leased = target.leaseUntil && target.leaseUntil.getTime() > now;
    const unsettled =
      target.switchStartedAt && target.switchStartedAt.getTime() !== mark?.getTime();
    if (leased || unsettled) plan.busy.push(target);
    else if (target.status === "DRAFT" || target.status === "FAILED") plan.local.push(target);
    else if (target.status === "PUBLICATION_UNKNOWN" && !target.nextAttemptAt)
      plan.unconfirmed.push(target);
    else if (target.status === "SCHEDULED" && !target.providerPostId)
      (canPublish(target, to) ? plan.local : plan.unsupported).push(target);
    else if (
      target.status === "PUBLISHING" &&
      target.provider === "ZERNIO" &&
      target.providerPostId &&
      target.post.scheduledAt &&
      target.post.scheduledAt.getTime() > now + MIN_LEAD_MS
    )
      (canPublish(target, to) ? plan.atZernio : plan.unsupported).push(target);
    else plan.busy.push(target);
  }
  return plan;
}

export function describePost(target: Target): PostRef {
  return {
    id: target.postId,
    caption: (target.caption ?? target.post.caption).slice(0, 80),
    scheduledAt: target.post.scheduledAt,
  };
}
