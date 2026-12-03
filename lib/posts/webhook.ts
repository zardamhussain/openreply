import { z } from "zod";
import { prisma } from "@/lib/db/client";

// A verified webhook only wakes the status lookup. A delayed failure cannot undo
// a verified success, and provider identifiers always come from the account API.
const accountId = z.string().min(1).max(200);
const eventSchema = z.object({
  id: z.string().min(1).max(200),
  event: z.enum([
    "post.platform.published",
    "post.platform.failed",
    "post.published",
    "post.failed",
    "post.partial",
    "post.cancelled",
  ]),
  test: z.boolean().optional(),
  account: z
    .object({ accountId: accountId.optional(), id: accountId.optional() })
    .optional(),
  post: z.object({
    _id: accountId.optional(),
    id: accountId.optional(),
    platforms: z
      .array(z.object({ accountId: accountId.optional() }))
      .optional(),
  }),
});

export async function wakePublicationFromWebhook(
  payload: unknown,
  workspaceId: string,
  connectionId: string,
) {
  const parsed = eventSchema.safeParse(payload);
  if (!parsed.success) return false;
  const event = parsed.data;
  if (event.test) return true;
  const remoteId = event.post._id ?? event.post.id;
  const platformAccount = event.account?.accountId ?? event.account?.id;
  const accountIds = platformAccount
    ? [platformAccount]
    : (event.post.platforms ?? []).flatMap((p) =>
        p.accountId ? [p.accountId] : [],
      );
  if (!remoteId || !accountIds.length) return true;
  await prisma.$transaction(async (tx) => {
    const where = {
      providerPostId: remoteId,
      provider: "ZERNIO" as const,
      socialAccount: {
        workspaceId,
        zernioConnectionId: connectionId,
        zernioAccountId: { in: accountIds },
      },
      post: { workspaceId },
      status: {
        in: ["PUBLISHING", "PUBLICATION_UNKNOWN"] as (
          "PUBLISHING" | "PUBLICATION_UNKNOWN"
        )[],
      },
    };
    const target = await tx.scheduledPostTarget.findFirst({
      where,
      select: { id: true },
    });
    if (!target) return;
    const receipt = await tx.webhookEvent.createMany({
      data: [
        {
          id: `publication/${connectionId}/${event.id}`,
          workspaceId,
          object: event.event,
          payload: { targetId: target.id },
          status: "PROCESSED",
          processedAt: new Date(),
        },
      ],
      skipDuplicates: true,
    });
    if (receipt.count)
      await tx.scheduledPostTarget.updateMany({
        where,
        data: { nextAttemptAt: new Date() },
      });
  });
  return true;
}
