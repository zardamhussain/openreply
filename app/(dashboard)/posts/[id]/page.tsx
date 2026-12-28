import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";
import { prisma } from "@/lib/db/client";
import { postInclude } from "@/lib/posts/query";
import { button, MediaPreview, label } from "@/components/posts/post-elements";
import { publishingStatus } from "@/lib/posts/status";
import { canEditPost } from "@/lib/posts/editable";
import { aiLabelNote } from "@/components/posts/ai-label";
import { getI18n } from "@/lib/i18n/server";
import PostAction from "@/components/posts/post-action";

export default async function PostDetails({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const context = await getCurrentWorkspaceContext();
  if (!context) redirect("/login");
  const { id } = await params;
  const { t: translate } = await getI18n();
  const post = await prisma.scheduledPost.findFirst({
    where: { id, workspaceId: context.workspaceId },
    include: postInclude,
  });
  if (!post) notFound();
  const events = await prisma.operationalEvent.findMany({
    where: {
      workspaceId: context.workspaceId,
      payload: { path: ["postId"], equals: id },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: { id: true, createdAt: true, message: true },
  });
  const manage = canManageWorkspace(context.role);
  const editable =
    !post.cancelledAt && canEditPost(post.targets, post.scheduledAt);
  function date(d: Date) {
    return (
      d.toLocaleString("en", { timeZone: post!.timezone }) +
      " " +
      post!.timezone
    );
  }
  return (
    <main className="max-w-4xl space-y-6">
      <Link href="/posts" className="text-sm text-muted">
        ← Posts
      </Link>
      <h1 className="text-3xl font-semibold">Post details</h1>
      <section className="panel space-y-3 rounded p-5">
        <p className="whitespace-pre-wrap">{post.caption}</p>
        <div className="flex flex-wrap gap-3">
          {post.media.map((a) => (
            <MediaPreview key={a.id} asset={a} />
          ))}
        </div>
        <p className="text-sm text-muted">
          Created {date(post.createdAt)}
          {post.scheduledAt && " · Scheduled " + date(post.scheduledAt)}
          {post.originalScheduledAt &&
            +post.originalScheduledAt !== Number(post.scheduledAt) &&
            " · Originally scheduled " + date(post.originalScheduledAt)}
        </p>
        {manage && (
          <div className="flex gap-2">
            {editable && (
              <>
                <Link className={button} href={"/posts/new?edit=" + id}>
                  Edit or reschedule
                </Link>
                <PostAction id={id} revision={post.revision} action="cancel">
                  Cancel post
                </PostAction>
              </>
            )}
            <PostAction id={id} revision={post.revision} action="duplicate">
              Duplicate draft
            </PostAction>
          </div>
        )}
      </section>
      {post.targets.map((t) => (
        <section className="panel space-y-3 rounded p-5" key={t.id}>
          <h2 className="font-semibold">
            {label(t.platform)} · @{t.socialAccount?.username ?? "Disconnected"}
          </h2>
          {post.aiGenerated && (
            <p className="text-sm text-muted">
              {translate("AI-generated content")} ·{" "}
              {translate(aiLabelNote(t.platform, t.provider))}
            </p>
          )}
          {t.videoTitle && (
            <p className="font-medium">Title · {t.videoTitle}</p>
          )}
          {t.videoVisibility && (
            <p className="text-sm text-muted">
              {[
                "Visibility · " + label(t.videoVisibility),
                "Made for kids · " + (t.videoMadeForKids ? "Yes" : "No"),
                ...(t.videoSyntheticMedia
                  ? ["Altered or synthetic content"]
                  : []),
              ].join(" · ")}
            </p>
          )}
          {t.collaborators.length > 0 && (
            <p className="text-sm text-muted">
              Collaborators · {t.collaborators.map((u) => "@" + u).join(", ")}
            </p>
          )}
          {t.trialGraduationStrategy && (
            <p className="text-sm text-muted">
              Trial Reel ·{" "}
              {t.trialGraduationStrategy === "SS_PERFORMANCE"
                ? "Auto-graduate on performance"
                : "Manual graduation in Instagram app"}
            </p>
          )}
          {t.caption != null && (
            <p className="whitespace-pre-wrap">{t.caption}</p>
          )}
          <p>
            Publishing · {label(publishingStatus(t, post.scheduledAt))}{" "}
            {t.publishedAt && date(t.publishedAt)}
          </p>
          {t.postUrl && (
            <a href={t.postUrl} className="underline">
              View published post
            </a>
          )}
          <p>
            Campaign · {label(t.campaignStatus)}{" "}
            {t.campaignId && (
              <Link className="underline" href={"/campaigns/" + t.campaignId}>
                View campaign
              </Link>
            )}
          </p>
          {[t.lastError, t.campaignError].filter(Boolean).map((e, i) => (
            <p key={i} className="text-warning">
              {e}
            </p>
          ))}
          {manage && t.status === "FAILED" && (
            <PostAction
              id={id}
              revision={post.revision}
              targetId={t.id}
              action="retry-publication"
            >
              Retry publishing
            </PostAction>
          )}
          {manage && t.status === "PUBLICATION_UNKNOWN" && (
            <PostAction
              id={id}
              revision={post.revision}
              targetId={t.id}
              action="reconcile"
            >
              Check provider status
            </PostAction>
          )}
          {manage &&
            t.status === "PUBLISHED" &&
            t.campaignStatus === "FAILED" && (
              <PostAction
                id={id}
                revision={post.revision}
                targetId={t.id}
                action="retry-campaign"
              >
                Retry campaign activation only
              </PostAction>
            )}
        </section>
      ))}
      <section>
        <h2 className="mb-3 font-semibold">Activity</h2>
        {events.map((e) => (
          <p className="text-sm" key={e.id}>
            {date(e.createdAt)} · {e.message}
          </p>
        ))}
      </section>
    </main>
  );
}
