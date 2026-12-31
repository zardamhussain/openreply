import { prisma } from '@/lib/db/client';
import { getDMQueue, MESSAGE_JOB_NAME, POSTBACK_JOB_NAME } from '@/lib/queue/client';
import { parseCommentEvents, parseMessageEvents, parsePostbackEvents, parseReadEvents } from '@/lib/meta/webhook';
import { OTHER_SIDE_DELAY_MS, sentBeforeSwitch, takeEvent } from '@/lib/queue/provider-overlap';
import { ACCOUNT_IDS, idAtZernio, whereAnyId } from '@/lib/instagram/account-ids';
import { applyWebhookToInbox } from '@/lib/provider-data/inbox';
import { Prisma, AccountProvider } from '@/app/generated/prisma/client';

const OPENING_DM_READ_FALLBACK_DELAY_MS = 5 * 60 * 1000;
type InstagramPayload = Parameters<typeof parseCommentEvents>[0];

export async function processInstagramWebhook({ payload: incoming, provider, workspaceId }: {
  payload: InstagramPayload; provider: AccountProvider; workspaceId?: string;
}) {
  if (incoming.object !== 'instagram' || !Array.isArray(incoming.entry)) return;
  const accounts = await prisma.socialAccount.findMany({
    where: {
      platform: 'INSTAGRAM',
      ...whereAnyId(incoming.entry.map(e => e.id)),
      // The account's own provider, or the one it was moved away from.
      AND: { OR: [
        { provider },
        provider === 'META'
          ? { provider: 'ZERNIO', metaLogin: { not: null } }
          : { provider: 'META', zernioAccountId: { not: null } },
      ] },
      ...(workspaceId ? { workspaceId } : {}),
    },
    select: { id: true, ...ACCOUNT_IDS, workspaceId: true, provider: true, zernioAccountId: true,
      metaLogin: true, personIdsMatch: true, providerChangedAt: true },
  });
  // By the ID this provider uses, which may not be the one of the provider in charge.
  const accountMap = new Map(accounts.map(a =>
    [a.provider === provider ? a.platformUserId : provider === 'ZERNIO' ? idAtZernio(a) : a.instagramId ?? a.platformUserId, a]));
  const payload = { ...incoming, entry: incoming.entry.flatMap((entry) => {
    const account = accountMap.get(entry.id);
    if (!account) return [];
    if (account.provider === provider) return [entry];
    // Moved away from this provider. The DMs it sent are still in people's
    // inboxes, so a tap on one of their buttons counts. So does a message from
    // just before the switch: the provider now in charge may have reported it
    // too early.
    // Zernio still answers the people it reported. Meta's token is gone once an
    // account is back at Zernio, so people known only to Meta are out of reach.
    if (provider === 'META' && account.personIdsMatch === false) return [];
    const messaging = entry.messaging?.filter(event =>
      event.postback || (event.message && sentBeforeSwitch(event.timestamp, account.providerChangedAt)));
    return messaging?.length ? [{ id: entry.id, time: entry.time, messaging }] : [];
  }) };
  if (!payload.entry.length) return;
  /**
   * How to queue a message or tap that could be reported twice, or null if it
   * was. One from the provider not in charge waits first, and the worker then
   * checks whether it still needs an answer.
   */
  const takeOnce = async (
    event: { instagramAccountId: string; userId: string; sentAt?: number; mid?: string }, content: string,
  ) => {
    const account = accountMap.get(event.instagramAccountId);
    if (!account) return null;
    const at = event.sentAt ?? Date.now();
    if (account.provider !== provider)
      return { data: { otherSide: { source: provider, at } }, options: { delay: OTHER_SIDE_DELAY_MS } };
    const once = { data: {}, options: {} };
    if (!account.zernioAccountId && !account.metaLogin) return once;
    return (await takeEvent(account, { content, userId: event.userId, source: provider, at, mid: event.mid }))
      ? once : null;
  };
  const webhookEvent = await prisma.webhookEvent.create({
    data: {
      object:
        typeof payload === "object" && payload && "object" in payload
          ? String(payload.object)
          : null,
      payload: payload as unknown as Prisma.InputJsonValue,
      ...(workspaceId ? { workspaceId } : {}),
      status: "PENDING",
    },
  });

  try {
    const commentEvents = parseCommentEvents(
      payload as Parameters<typeof parseCommentEvents>[0]
    );
    const queue = getDMQueue();

    for (const event of commentEvents) {
      const account = accountMap.get(event.instagramAccountId);
      if (!account) continue;

      await queue.add(
        "process-comment",
        {
          instagramAccountId: event.instagramAccountId,
          accountConnectionId: accountMap.get(event.instagramAccountId)?.id,
          commentId: event.commentId,
          commentText: event.commentText,
          commenterId: event.commenterId,
          commenterName: event.commenterName,
          mediaId: event.mediaId,
          originalMediaId: event.originalMediaId,
          source: "WEBHOOK",
        },
        {
          jobId: `comment_${event.instagramAccountId}_${event.commentId}`,
        }
      );

      if (account) {
        await prisma.webhookEvent.update({
          where: { id: webhookEvent.id },
          data: { workspaceId: account.workspaceId },
        });
      }
    }

    // Button taps from opening DMs → deliver the reveal message.
    const postbackEvents = parsePostbackEvents(
      payload as Parameters<typeof parsePostbackEvents>[0]
    );

    for (const event of postbackEvents) {
      const once = await takeOnce(event, event.payload);
      if (!once) continue;
      await queue.add(
        POSTBACK_JOB_NAME,
        {
          instagramAccountId: event.instagramAccountId,
          conversationId: event.conversationId,
          accountConnectionId: accountMap.get(event.instagramAccountId)?.id,
          userId: event.userId,
          payload: event.payload,
          mid: event.mid,
          side: provider,
          ...once.data,
        },
        {
          ...once.options,
          // BullMQ forbids ":" in custom job ids, and the payload is
          // "reveal:<id>", so build with underscores and strip any colons.
          jobId: `postback_${event.instagramAccountId}_${event.userId}_${(
            event.mid ?? event.payload
          ).replace(/:/g, "_")}`,
        }
      );
    }

    // Inbound DMs → keyword-triggered autoreply.
    const messageEvents = parseMessageEvents(
      payload as Parameters<typeof parseMessageEvents>[0]
    );

    for (const event of messageEvents) {
      const account = accountMap.get(event.instagramAccountId);
      const once = await takeOnce({ ...event, userId: event.senderId, mid: event.messageId }, event.messageText);
      if (!account || !once) continue;

      await queue.add(
        MESSAGE_JOB_NAME,
        {
          instagramAccountId: event.instagramAccountId,
          conversationId: event.conversationId,
          accountConnectionId: accountMap.get(event.instagramAccountId)?.id,
          messageId: event.messageId,
          messageText: event.messageText,
          senderId: event.senderId,
          side: provider,
          ...once.data,
        },
        {
          ...once.options,
          // Message ids can contain characters BullMQ rejects in a job id (":"
          // in particular). base64url encodes into exactly the allowed alphabet
          // and stays injective — substituting invalid characters would let two
          // distinct mids collapse onto one job id, silently dropping a reply.
          jobId: `message_${event.instagramAccountId}_${Buffer.from(
            event.messageId
          ).toString("base64url")}`,
        }
      );

      if (account) {
        await prisma.webhookEvent.update({
          where: { id: webhookEvent.id },
          data: { workspaceId: account.workspaceId },
        });
      }
    }

    // If a user reads the opening DM and never taps the button, deliver the
    // same next-step DM after five minutes. The worker no-ops this delayed job
    // if a real button tap has already delivered the reveal.
    const readEvents = parseReadEvents(
      payload as Parameters<typeof parseReadEvents>[0]
    );

    for (const event of readEvents) {
      const openingLogs = await prisma.deliveryLog.findMany({
        where: {
          commenterId: event.userId,
          status: "SENT",
          automation: {
            isActive: true,
            openingDmEnabled: true,
            socialAccountId: accountMap.get(event.instagramAccountId)?.id ?? '',
          },
        },
        select: {
          automation: {
            select: {
              id: true,
            },
          },
        },
      });

      const scheduledAutomationIds = new Set<string>();
      for (const log of openingLogs) {
        const automation = log.automation;
        if (scheduledAutomationIds.has(automation.id)) continue;
        scheduledAutomationIds.add(automation.id);

        await queue.add(
          POSTBACK_JOB_NAME,
          {
            instagramAccountId: event.instagramAccountId,
            conversationId: event.conversationId,
            accountConnectionId: accountMap.get(event.instagramAccountId)?.id,
            userId: event.userId,
            payload: `reveal:${automation.id}`,
            side: provider,
            fallback: true,
          },
          {
            delay: OPENING_DM_READ_FALLBACK_DELAY_MS,
            jobId: `read_fallback_${event.instagramAccountId}_${event.userId}_${automation.id}`,
          }
        );
      }
    }

    await prisma.webhookEvent.update({
      where: { id: webhookEvent.id },
      data: {
        status: "PROCESSED",
        processedAt: new Date(),
      },
    });

    // The other provider's conversation IDs mean nothing in this Inbox.
    await applyWebhookToInbox(
      payload.entry.filter(e => accountMap.get(e.id)?.provider === provider), accountMap, provider,
    );
    return;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await prisma.webhookEvent.update({
      where: { id: webhookEvent.id },
      data: {
        status: "FAILED",
        errorMessage: message,
        processedAt: new Date(),
      },
    });

    throw error;
  }
}
