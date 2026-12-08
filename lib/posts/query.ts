import { z } from "zod";
import {
  Prisma,
  PublishingStatus,
  ActivationStatus,
  SocialPlatform,
} from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { ApiError as PostError } from "@/lib/integrations/http";

export const accountFields = {
  id: true,
  username: true,
  platform: true,
  provider: true,
  tokenExpiresAt: true,
  publishingGranted: true,
} as const;
export const postInclude = {
  targets: {
    include: { socialAccount: { select: accountFields } },
    orderBy: { id: "asc" },
  },
  media: { orderBy: { position: "asc" } },
} satisfies Prisma.ScheduledPostInclude;

export async function getPost(workspaceId: string, id: string) {
  const post = await prisma.scheduledPost.findFirst({
    where: { id, workspaceId },
    include: postInclude,
  });
  if (!post) throw new PostError("Post not found.", 404);
  return post;
}

const filters = z.object({
  platform: z.enum(SocialPlatform).optional(),
  status: z.enum(PublishingStatus).optional(),
  campaign: z.enum(ActivationStatus).optional(),
  account: z.string().optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
});

export async function listPosts(workspaceId: string, params: URLSearchParams) {
  const f = filters.parse(Object.fromEntries(params));
  const dates = { gte: f.from, lt: f.to };
  const target: Prisma.ScheduledPostTargetWhereInput = {
    platform: f.platform,
    status: f.status,
    campaignStatus: f.campaign,
    socialAccountId: f.account,
  };
  if (f.status === "SCHEDULED") {
    delete target.status;
    target.OR = [
      { status: "SCHEDULED" },
      {
        status: "PUBLISHING",
        provider: "ZERNIO",
        providerPostId: { not: null },
        post: { scheduledAt: { gt: new Date() } },
      },
    ];
  }
  const where: Prisma.ScheduledPostWhereInput = {
    workspaceId,
    ...(Object.values(target).some(Boolean) && { targets: { some: target } }),
    ...((f.from || f.to) && {
      OR: [
        { scheduledAt: dates },
        { targets: { some: { ...target, publishedAt: dates } } },
      ],
    }),
  };
  const rows = await prisma.scheduledPost.findMany({
    where,
    include: postInclude,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 31,
    skip: (f.page - 1) * 30,
  });
  return { posts: rows.slice(0, 30), hasMore: rows.length > 30 };
}
