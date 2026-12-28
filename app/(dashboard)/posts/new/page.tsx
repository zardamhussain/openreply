import { redirect } from "next/navigation";
import {
  getCurrentWorkspaceContext,
  canManageWorkspace,
} from "@/lib/workspace-access";
import { prisma } from "@/lib/db/client";
import { accountFields, getPost } from "@/lib/posts/query";
import PostComposer from "@/components/posts/composer";

export default async function NewPost({
  searchParams,
}: {
  searchParams: Promise<{ date?: string; edit?: string }>;
}) {
  const context = await getCurrentWorkspaceContext();
  if (!context) redirect("/login");
  if (!canManageWorkspace(context.role)) redirect("/posts");
  const query = await searchParams;
  const accounts = await prisma.socialAccount.findMany({
    where: { workspaceId: context.workspaceId },
    select: accountFields,
    orderBy: { username: "asc" },
  });
  const post = query.edit
    ? await getPost(context.workspaceId, query.edit)
    : null;
  return (
    <PostComposer
      key={post?.id}
      accounts={accounts.map((a) => ({
        ...a,
        expired: !!a.tokenExpiresAt && a.tokenExpiresAt <= new Date(),
      }))}
      existing={
        post && {
          id: post.id,
          revision: post.revision,
          caption: post.caption,
          aiGenerated: post.aiGenerated,
          timezone: post.timezone,
          scheduledAt: post.scheduledAt?.toISOString(),
          media: post.media.map(({ url, mimeType, thumbnailUrl }) => ({ url, mimeType, thumbnailUrl })),
          targets: post.targets.flatMap((t) =>
            t.socialAccountId
              ? [
                  {
                    socialAccountId: t.socialAccountId,
                    caption: t.caption,
                    videoTitle: t.videoTitle,
                    videoVisibility: t.videoVisibility,
                    videoCategoryId: t.videoCategoryId,
                    videoMadeForKids: t.videoMadeForKids,
                    videoSyntheticMedia: t.videoSyntheticMedia,
                    collaborators: t.collaborators,
                    trialGraduationStrategy: t.trialGraduationStrategy,
                    campaignConfig: t.campaignConfig,
                  },
                ]
              : [],
          ),
        }
      }
      date={query.date}
    />
  );
}
