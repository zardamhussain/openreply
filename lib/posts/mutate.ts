import { createHash } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import type { WorkspaceContext } from "@/lib/workspace-access";
import { validatePendingCampaign } from "@/lib/campaigns/config";
import {
  publicMediaUrl,
  mediaTypeFromUrl,
  videoThumbnailUrl,
  validatePublicationContent,
  normalizeInstagramCollaborators,
} from "@/lib/scheduler/media";
import { ApiError as PostError } from "@/lib/integrations/http";
import { canEditPost } from "./editable";
import { mayStillBeRestored } from "./moved-post";
import { cancelRemotePublication, RemoteUnreachableError } from "@/lib/scheduler/provider";
import { postInclude } from "./query";

const mediaSchema = z.object({
  url: z.string().min(1).max(8192).transform((raw,ctx) => {
    try { return publicMediaUrl(raw); }
    catch { ctx.addIssue({code:"custom",message:"Enter a public HTTPS image or video URL."}); return z.NEVER; }
  }),
  thumbnailUrl: z.string().max(8192).nullish(),
  mimeType: z.enum(["image/jpeg","image/png","video/mp4"]).optional(),
}).transform((asset, ctx) => {
  const mimeType = asset.mimeType ?? mediaTypeFromUrl(asset.url);
  if (!mimeType) {
    ctx.addIssue({code:"custom",message:"Supply mimeType for a URL without a recognized file extension."});
    return z.NEVER;
  }
  if (mimeType !== "video/mp4") return { url: asset.url, mimeType };
  try {
    return { url: asset.url, mimeType, thumbnailUrl: videoThumbnailUrl(asset.thumbnailUrl) };
  } catch {
    ctx.addIssue({ code: "custom", path: ["thumbnailUrl"], message: "Enter a public HTTPS thumbnail image URL for each video." });
    return z.NEVER;
  }
});
const bodySchema = z.object({
  idempotencyKey: z.string().uuid(),
  revision: z.number().int().positive().optional(),
  intent: z.enum(["draft", "schedule", "publish"]),
  caption: z.string().max(10000),
  // No default: an omitted value keeps the request hash of existing callers, and
  // keeps a saved disclosure when a caller that does not know the field edits the post.
  aiGenerated: z.boolean().optional(),
  timezone: z.string().max(100),
  scheduledAt: z.iso.datetime().optional(),
  targets: z
    .array(
      z.object({
        socialAccountId: z.string().min(1),
        caption: z.string().max(10000).nullable().optional(),
        videoTitle: z.string().max(200).nullable().optional(),
        videoVisibility: z.enum(["public", "unlisted", "private"]).nullable().optional(),
        videoCategoryId: z.string().max(4).nullable().optional(),
        videoMadeForKids: z.boolean().nullable().optional(),
        videoSyntheticMedia: z.boolean().nullable().optional(),
        collaborators: z.array(z.string().max(64)).max(10).nullable().optional(),
        trialGraduationStrategy: z
          .enum(["MANUAL", "SS_PERFORMANCE"])
          .nullable()
          .optional(),
        campaignConfig: z.unknown().nullable().optional(),
      }),
    )
    .min(1)
    .max(50),
  media: z.array(mediaSchema).max(20),
});
type Tx = Prisma.TransactionClient;
async function lockPost(
  tx: Tx,
  workspaceId: string,
  id: string,
  revision: number | undefined,
) {
  await tx.$queryRaw`SELECT id FROM "ScheduledPost" WHERE id = ${id} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
  const row = await tx.scheduledPost.findFirst({
    where: { id, workspaceId },
    include: postInclude,
  });
  if (!row) throw new PostError("Post not found.", 404);
  if (row.revision !== revision)
    throw new PostError("This post changed. Refresh before editing.", 409);
  return row;
}
function assertEditable(post: Awaited<ReturnType<typeof lockPost>>) {
  if (post.cancelledAt || !canEditPost(post.targets, post.scheduledAt)) {
    throw new PostError("Publication has already started for this post.", 409);
  }
}
// Only replace local identities after each previously submitted remote schedule acknowledges cancellation.
// A failed request leaves its original remote ID available to read-only reconciliation.
async function cancelRemoteSchedules(
  tx: Tx,
  post: Awaited<ReturnType<typeof lockPost>>,
) {
  for (const target of post.targets) {
    if (!target.providerPostId || target.lastErrorCode === "REMOTE_UNSCHEDULED")
      continue;
    const account = await tx.socialAccount.findFirst({
      where: {
        id: target.socialAccountId ?? "",
        workspaceId: post.workspaceId,
        provider: "ZERNIO",
      },
    });
    if (!account)
      return new PostError(
        "Reconnect the original publishing account before changing this schedule.",
        409,
      );
    // A request to schedule it again may still reach Zernio after ours.
    if (mayStillBeRestored(target))
      return new PostError(
        "OpenReply asked Zernio to put this post back on its schedule and is waiting for the result. Try again in a few minutes.",
        409,
      );
    try {
      await cancelRemotePublication(account, target.providerPostId);
    } catch (error) {
      await tx.scheduledPostTarget.update({
        where: { id: target.id },
        data: {
          nextAttemptAt: new Date(),
          lastError: "Could not confirm removal from the provider schedule.",
        },
      });
      if (target.switchStartedAt && error instanceof RemoteUnreachableError)
        return new PostError(
          "Zernio is not answering, so OpenReply cannot tell whether this post is out. OpenReply will not send it late by itself. Try again when Zernio answers.",
          409,
        );
      return new PostError(
        "The provider did not confirm cancellation. Check the original schedule before retrying.",
        409,
      );
    }
    await tx.scheduledPostTarget.update({
      where: { id: target.id },
      data: {
        status: "CANCELLED",
        lastErrorCode: "REMOTE_UNSCHEDULED",
        nextAttemptAt: null,
        switchStartedAt: null,
        zernioDraftId: null,
      },
    });
    await record(
      tx,
      post.workspaceId,
      post.id,
      "Provider confirmed removal from schedule",
    );
  }
}
async function record(
  tx: Tx,
  workspaceId: string,
  postId: string,
  message: string,
) {
  await tx.operationalEvent.create({
    data: { source: "SYSTEM", workspaceId, message, payload: { postId } },
  });
}
export async function savePost(
  context: Pick<WorkspaceContext, "workspaceId" | "userId">,
  raw: unknown,
  id?: string,
) {
  const input = bodySchema.parse(raw);
  const { workspaceId, userId } = context;
  const requestHash = createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex");
  try {
    new Intl.DateTimeFormat("en", { timeZone: input.timezone });
  } catch {
    throw new PostError("Choose a valid IANA timezone.");
  }
  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${workspaceId + input.idempotencyKey},0))`;
      if (!id) {
        const prior = await tx.scheduledPost.findFirst({
          where: { workspaceId, idempotencyKey: input.idempotencyKey },
        });
        if (prior && prior.requestHash !== requestHash)
          throw new PostError(
            "This idempotency key already belongs to another submission.",
            409,
          );
        if (prior) return { id: prior.id, revision: prior.revision };
      }
      const existing = id
        ? await lockPost(tx, workspaceId, id, input.revision)
        : null;
      if (existing) assertEditable(existing);
      const scheduledAt =
        input.intent === "draft"
          ? null
          : input.intent === "publish"
            ? new Date()
            : new Date(input.scheduledAt ?? "");
      if (input.intent === "schedule" && !(scheduledAt!.getTime() > Date.now()))
        throw new PostError("Choose a future publication time.");
      const accountIds = input.targets.map((t) => t.socialAccountId);
      // A switch between Zernio and Meta moves the posts it can see. Wait for
      // one that is running, so this post gets the provider it ends with.
      await tx.$queryRaw`SELECT id FROM "SocialAccount" WHERE "workspaceId" = ${workspaceId} AND id IN (${Prisma.join(accountIds)}) ORDER BY id FOR SHARE`;
      const accounts = await tx.socialAccount.findMany({
        where: { workspaceId, id: { in: accountIds } },
      });
      if (accounts.length !== input.targets.length)
        throw new PostError(
          "Select distinct connected accounts in this workspace.",
        );
      const media = input.media.map((asset, position) => ({ ...asset, position }));
      const targets = input.targets.map((target) => {
        const account = accounts.find((a) => a.id === target.socialAccountId)!;
        if (input.intent !== "draft") {
          if (
            account.provider === "META" &&
            account.platform === "INSTAGRAM" &&
            account.publishingGranted === false
          )
            throw new PostError(
              "Reconnect @" + account.username + " with publishing permission.",
            );
          if (account.tokenExpiresAt && account.tokenExpiresAt <= new Date())
            throw new PostError(
              "Reconnect @" + account.username + " before scheduling.",
            );
          try {
            validatePublicationContent(
              account.platform,
              target.caption ?? input.caption,
              media,
              account.provider,
              target,
            );
          } catch (error) {
            throw new PostError(
              error instanceof Error ? error.message : "Unsupported content.",
            );
          }
        }
        let collaborators: string[];
        try {
          collaborators = normalizeInstagramCollaborators(target.collaborators);
        } catch (error) {
          throw new PostError(
            error instanceof Error ? error.message : "Invalid collaborators.",
          );
        }
        if (collaborators.length > 0 && account.platform !== "INSTAGRAM")
          throw new PostError(
            "Collaborators are supported on Instagram posts only.",
          );
        if (collaborators.includes(account.username.toLowerCase()))
          throw new PostError(
            "Cannot invite the publishing account as a collaborator.",
          );
        const trialGraduationStrategy = target.trialGraduationStrategy ?? null;
        if (trialGraduationStrategy) {
          if (account.platform !== "INSTAGRAM")
            throw new PostError(
              "Trial Reels are supported on Instagram posts only.",
            );
          if (
            input.intent !== "draft" &&
            (media.length !== 1 || media[0]?.mimeType !== "video/mp4")
          )
            throw new PostError("Trial Reels require a single MP4 video.");
        }
        // YouTube has no comment inbox in OpenReply, so it cannot start a campaign.
        if (target.campaignConfig != null && account.platform === "YOUTUBE")
          throw new PostError(
            "YouTube has no comment automation. Remove the campaign from this destination.",
          );
        const config =
          target.campaignConfig != null && account.platform !== "YOUTUBE"
            ? validatePendingCampaign(account.platform, target.campaignConfig)
            : undefined;
        return {
          socialAccountId: account.id,
          platform: account.platform,
          provider: account.provider,
          caption: target.caption,
          videoTitle: target.videoTitle ?? null,
          videoVisibility: target.videoVisibility ?? null,
          videoCategoryId: target.videoCategoryId ?? null,
          videoMadeForKids: target.videoMadeForKids ?? null,
          videoSyntheticMedia: target.videoSyntheticMedia ?? null,
          collaborators,
          trialGraduationStrategy,
          status:
            input.intent === "draft"
              ? ("DRAFT" as const)
              : ("SCHEDULED" as const),
          campaignConfig: config,
          campaignStatus: config
            ? ("PENDING" as const)
            : ("NOT_CONFIGURED" as const),
        };
      });
      const data = {
        caption: input.caption,
        aiGenerated: input.aiGenerated ?? existing?.aiGenerated ?? false,
        timezone: input.timezone,
        scheduledAt,
        originalScheduledAt: existing?.originalScheduledAt ?? scheduledAt,
        targets: { create: targets },
        media: { create: media },
      };
      if (existing) {
        const error = await cancelRemoteSchedules(tx, existing);
        if (error) return { error };
      }
      const post = existing
        ? await tx.scheduledPost.update({
            where: { id: existing.id },
            data: {
              ...data,
              revision: { increment: 1 },
              targets: { deleteMany: {}, create: targets },
              media: { deleteMany: {}, create: media },
            },
          })
        : await tx.scheduledPost.create({
            data: {
              ...data,
              workspaceId,
              requestHash,
              createdById: userId,
              idempotencyKey: input.idempotencyKey,
            },
          });
      await record(
        tx,
        workspaceId,
        post.id,
        input.intent === "draft"
          ? "Draft saved"
          : existing
            ? "Publication schedule updated"
            : "Publication scheduled",
      );
      return { id: post.id, revision: post.revision };
    },
    { timeout: 60000 },
  );
  if (result.error) throw result.error;
  return result;
}

const actionSchema = z.object({
  action: z.enum([
    "duplicate",
    "cancel",
    "retry-publication",
    "retry-campaign",
    "reconcile",
  ]),
  revision: z.number().int().positive(),
  targetId: z.string().optional(),
  idempotencyKey: z.string().uuid().optional(),
});
export async function actOnPost(
  context: Pick<WorkspaceContext, "workspaceId" | "userId">,
  id: string,
  raw: unknown,
) {
  const { action, targetId, revision, idempotencyKey } =
    actionSchema.parse(raw);
  const { workspaceId, userId } = context;
  const result = await prisma.$transaction(
    async (tx) => {
      const post = await lockPost(tx, workspaceId, id, revision);
      if (action === "duplicate") {
        if (post.targets.some((t) => !t.socialAccountId))
          throw new PostError(
            "A publishing account has been disconnected.",
            409,
          );
        if (!idempotencyKey)
          throw new PostError("A duplicate request needs an idempotency key.");
        const draft = await tx.scheduledPost.upsert({
          where: {
            workspaceId_idempotencyKey: { workspaceId, idempotencyKey },
          },
          update: {},
          create: {
            workspaceId,
            createdById: userId,
            idempotencyKey,
            caption: post.caption,
            aiGenerated: post.aiGenerated,
            timezone: post.timezone,
            media: {
              create: post.media.map(
                ({
                  url,
                  mimeType,
                  thumbnailUrl,
                  sizeBytes,
                  width,
                  height,
                  durationSeconds,
                  position,
                }) => ({
                  url,
                  mimeType,
                  thumbnailUrl,
                  sizeBytes,
                  width,
                  height,
                  durationSeconds,
                  position,
                }),
              ),
            },
            targets: {
              create: post.targets.map((t) => ({
                socialAccountId: t.socialAccountId,
                platform: t.platform,
                provider: t.provider,
                caption: t.caption,
                videoTitle: t.videoTitle,
                videoVisibility: t.videoVisibility,
                videoCategoryId: t.videoCategoryId,
                videoMadeForKids: t.videoMadeForKids,
                videoSyntheticMedia: t.videoSyntheticMedia,
                collaborators: t.collaborators,
                trialGraduationStrategy: t.trialGraduationStrategy,
                campaignConfig: t.campaignConfig ?? Prisma.DbNull,
                campaignStatus: t.campaignConfig ? "PENDING" : "NOT_CONFIGURED",
                status: "DRAFT",
              })),
            },
          },
        });
        return { id: draft.id };
      }
      if (action === "cancel") {
        assertEditable(post);
        const error = await cancelRemoteSchedules(tx, post);
        if (error) return { error };
        await tx.scheduledPostTarget.updateMany({
          where: { postId: id },
          data: {
            status: "CANCELLED",
            nextAttemptAt: null,
            switchStartedAt: null,
            zernioDraftId: null,
          },
        });
        await tx.scheduledPost.update({
          where: { id },
          data: { cancelledAt: new Date(), revision: { increment: 1 } },
        });
      } else {
        const target = post.targets.find((t) => t.id === targetId);
        if (!target) throw new PostError("Target not found.", 404);
        const now = new Date();
        const change =
          action === "retry-campaign"
            ? await tx.scheduledPostTarget.updateMany({
                where: {
                  id: target.id,
                  status: "PUBLISHED",
                  campaignStatus: "FAILED",
                  campaignId: null,
                },
                data: {
                  campaignStatus: "RETRY_PENDING",
                  campaignAttempts: 0,
                  nextAttemptAt: now,
                  campaignError: null,
                },
              })
            : action === "reconcile"
              ? await tx.scheduledPostTarget.updateMany({
                  where: { id: target.id, status: "PUBLICATION_UNKNOWN" },
                  data: { nextAttemptAt: now },
                })
              : await tx.scheduledPostTarget.updateMany({
                  where: {
                    id: target.id,
                    status: "FAILED",
                    nativePostId: null,
                  },
                  data: {
                    status: "RETRY_PENDING",
                    containerId: null,
                    providerState: Prisma.DbNull,
                    providerPostId: null,
                    publicationGeneration: { increment: 1 },
                    attempts: 0,
                    nextAttemptAt: now,
                    lastError: null,
                    lastErrorCode: null,
                  },
                });
        if (!change.count)
          throw new PostError(
            "This action is unavailable in the current state.",
            409,
          );
      }
      await record(tx, workspaceId, id, action);
      return { id };
    },
    { timeout: 60000 },
  );
  if (result.error) throw result.error;
  return result;
}
