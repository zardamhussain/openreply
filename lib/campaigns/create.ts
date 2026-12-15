import type { Prisma } from "@/app/generated/prisma/client";
import type { z } from "zod";
import type { createAutomationSchema } from "./config";
import { buildInitialCampaignLinks } from "./links";
import { generateReportShareSlug } from "@/lib/reports/share";

export function createCampaign(
  db: Pick<Prisma.TransactionClient, "automation">,
  workspaceId: string,
  socialAccountId: string,
  data: z.output<typeof createAutomationSchema>,
) {
  const linkCreates = buildInitialCampaignLinks({
    workspaceId,
    primaryUrl: data.trackedDestinationUrl,
    secondaryUrl: data.secondaryDestinationUrl,
    secondaryLabel: data.secondaryButtonLabel,
  });

  const { pendingNextReel, matchAnyPost, matchAnyWord, openingDmEnabled } =
    data;
  // A post is only stored for the "specific post" trigger.
  const isSpecificPost = !pendingNextReel && !matchAnyPost;
  const publicReplyList = (
    data.publicReplyMessages.length > 0
      ? data.publicReplyMessages
      : data.publicReplyMessage
        ? [data.publicReplyMessage]
        : []
  )
    .map((m) => m.trim())
    .filter(Boolean);

  return db.automation.create({
    data: {
      name: data.name,
      goal: data.goal,
      // A next-reel campaign has no post yet; the cron binds it once a reel is posted.
      postId: isSpecificPost ? data.postId : null,
      postUrl: isSpecificPost ? data.postUrl : null,
      pendingNextReel,
      matchAnyPost,
      keywords: matchAnyWord ? [] : data.keywords,
      matchAnyWord,
      dmTriggerEnabled: data.dmTriggerEnabled,
      dmMessage: data.dmMessage,
      openingDmEnabled,
      openingDmMessage: openingDmEnabled
        ? data.openingDmMessage || null
        : null,
      openingDmButtonLabel: openingDmEnabled
        ? data.openingDmButtonLabel || null
        : null,
      linkButtonLabel: data.linkButtonLabel || null,
      requireFollow: data.requireFollow,
      followPromptMessage: data.requireFollow
        ? data.followPromptMessage || null
        : null,
      followPromptButtonLabel: data.requireFollow
        ? data.followPromptButtonLabel || null
        : null,
      followUpEnabled: data.followUpEnabled,
      followUpMessage: data.followUpEnabled
        ? data.followUpMessage || null
        : null,
      followUpDelayMinutes: data.followUpEnabled
        ? data.followUpDelayMinutes
        : 0,
      publicReplyEnabled: data.publicReplyEnabled,
      publicReplyMessages: data.publicReplyEnabled
        ? publicReplyList
        : [],
      publicReplyMessage: data.publicReplyEnabled
        ? publicReplyList[0] ?? data.publicReplyMessage ?? null
        : null,
      isActive: data.isActive,
      wholeWordMatch: data.wholeWordMatch,
      utmCampaign: data.utmCampaign ?? null,
      utmContent: data.utmContent ?? null,
      workspaceId,
      socialAccountId,
      reportShareSlug: generateReportShareSlug(),
      ...(linkCreates.length > 0
        ? { trackedLinks: { create: linkCreates } }
        : {}),
    },
    include: {
      trackedLinks: true,
    },
  });
}
