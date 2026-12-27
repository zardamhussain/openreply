"use client";

/**
 * Campaign Detail
 *
 * Clicking a campaign opens this read-only view: a summary of the automation
 * on the left, and Insights / Preview tabs on the right. Edit, Stop/Resume and
 * a menu with the other actions sit above the tabs.
 */

import { useI18n } from "@/lib/i18n/provider";
import { useEffect, useRef, useState } from "react";
import { fetchApi, peekApi } from "@/lib/api-cache";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import ActionMenu from "@/components/action-menu";
import CampaignStatus from "@/components/campaign-status";
import StatCard from "@/components/stat-card";
import {
  deleteCampaign,
  duplicateCampaign,
  setCampaignActive,
} from "@/lib/campaigns/requests";
import CampaignPreview, { type PreviewTab } from "@/components/campaign-preview";

interface Campaign {
  id: string;
  name: string;
  postId: string | null;
  postUrl: string | null;
  pendingNextReel: boolean;
  matchAnyPost: boolean;
  keywords: string[];
  matchAnyWord: boolean;
  dmTriggerEnabled: boolean;
  dmMessage: string;
  openingDmEnabled: boolean;
  openingDmMessage: string | null;
  openingDmButtonLabel: string | null;
  linkButtonLabel: string | null;
  requireFollow: boolean;
  followPromptMessage: string | null;
  followPromptButtonLabel: string | null;
  followUpEnabled: boolean;
  followUpMessage: string | null;
  followUpDelayMinutes: number | null;
  publicReplyEnabled: boolean;
  publicReplyMessage: string | null;
  publicReplyMessages: string[];
  isActive: boolean;
  utmCampaign?: string | null;
  utmContent?: string | null;
  socialAccountId: string;
  socialAccount: { username: string; platform: "INSTAGRAM" | "THREADS" | "YOUTUBE" };
  trackedLinks?: {
    destinationUrl: string;
    resolvedDestinationUrl?: string;
    label?: string | null;
    trackedUrl?: string;
  }[];
  analytics: {
    sent: number;
    skipped: number;
    failed: number;
    clicks: number;
    ctr: number;
    topKeywords: { keyword: string; count: number }[];
  };
  _count: { deliveryLogs: number };
}

type CampaignsResponse = { success: boolean; data: Campaign[] };

type Tab = "insights" | "preview";

export default function CampaignDetailPage() {
  const { t, locale } = useI18n();
  const router = useRouter();
  const { id } = useParams<{ id: string }>();

  const [campaign, setCampaign] = useState<Campaign | null>(
    () =>
      peekApi<CampaignsResponse>("/api/automations")?.data.find(
        (c) => c.id === id
      ) ?? null
  );
  const [loading, setLoading] = useState(campaign === null);
  const [notFound, setNotFound] = useState(false);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [postThumb, setPostThumb] = useState<string | null>(null);
  const [postVideo, setPostVideo] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const videoDialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<Tab>("insights");
  const [previewTab, setPreviewTab] = useState<PreviewTab>("dm");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetchApi<CampaignsResponse>("/api/automations")
      .then((payload) => {
        if (!payload.success) return setNotFound(true);
        const found = payload.data.find((c) => c.id === id);
        if (!found) return setNotFound(true);
        setCampaign(found);
      })
      .catch(() => setNotFound(true))
      .finally(() => setLoading(false));
  }, [id]);

  const acct = campaign?.socialAccountId;
  const isThreads = campaign?.socialAccount.platform === "THREADS";
  const postId = campaign?.postId;

  useEffect(() => {
    if (!acct) return;
    const endpoint = isThreads ? "/api/threads/profile" : "/api/instagram/profile";
    const param = isThreads ? "socialAccountId" : "instagramAccountId";
    fetch(`${endpoint}?${param}=${acct}`)
      .then((r) => r.json())
      .then((d) =>
        setAvatarUrl(d.success ? d.data.profilePictureUrl ?? null : null)
      )
      .catch(() => setAvatarUrl(null));

    if (postId) {
      const postsEndpoint = isThreads ? "/api/threads/posts" : "/api/instagram/posts";
      fetch(`${postsEndpoint}?${param}=${acct}&limit=50`)
        .then((r) => r.json())
        .then((payload) => {
          if (!payload.success) return;
          const hit = (
            payload.data as {
              id: string;
              media_type?: string;
              thumbnail_url?: string;
              media_url?: string;
            }[]
          ).find((p) => p.id === postId);
          setPostThumb(hit?.thumbnail_url ?? hit?.media_url ?? null);
          setPostVideo(
            hit?.media_type === "VIDEO" ? hit.media_url ?? null : null
          );
        })
        .catch(() => setPostThumb(null));
    }
  }, [acct, isThreads, postId]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setActionFailed(false);
    try {
      await action();
    } catch (err) {
      console.error("Campaign action failed:", err);
      setActionFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const toggleActive = (current: Campaign) =>
    run(async () => {
      await setCampaignActive(current.id, !current.isActive);
      setCampaign({ ...current, isActive: !current.isActive });
    });

  const copyPostUrl = (postUrl: string) =>
    run(async () => {
      await navigator.clipboard.writeText(postUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });

  const duplicate = () =>
    run(async () => {
      const copy = await duplicateCampaign(id);
      router.push(`/campaigns/${copy.id}`);
    });

  function remove() {
    if (!confirm(t("Delete this campaign? This cannot be undone."))) return;
    void run(async () => {
      await deleteCampaign(id);
      router.push("/campaigns");
    });
  }

  if (loading) {
    return <div className="panel h-64 rounded" />;
  }
  if (notFound || !campaign) {
    return (
      <div className="panel rounded p-8 text-center">
        <p className="text-sm text-muted">{t("Campaign not found.")}</p>
        <button
          onClick={() => router.push("/campaigns")}
          className="mt-4 rounded border border-border px-4 py-2 text-sm text-muted hover:text-foreground"
        >
          {t("Back to campaigns")}
        </button>
      </div>
    );
  }

  const publicReplies =
    campaign.publicReplyMessages && campaign.publicReplyMessages.length > 0
      ? campaign.publicReplyMessages
      : campaign.publicReplyMessage
        ? [campaign.publicReplyMessage]
        : [];
  const hasLink = Boolean(campaign.trackedLinks?.[0]?.destinationUrl);
  const hasSecondLink = Boolean(campaign.trackedLinks?.[1]?.destinationUrl);

  const trigger = campaign.matchAnyPost
    ? t("Any post or reel")
    : campaign.pendingNextReel
      ? t("Your next reel")
      : t("A specific post or reel");
  const matchText = campaign.matchAnyWord
    ? t("Any comment")
    : campaign.keywords.join(", ") || t("No keywords");

  const { analytics, postUrl } = campaign;
  const thumb = postThumb && (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={postThumb}
      alt={t("Post")}
      className="h-14 w-14 rounded object-cover"
      onError={() => setPostThumb(null)}
    />
  );

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,340px)_1fr]">
      {/* Left: config summary */}
      <div className="space-y-6">
        <div className="flex items-center gap-2">
          <Link
            href="/campaigns"
            className="text-sm text-muted hover:text-foreground"
          >
            {t("← Campaigns")}
          </Link>
        </div>
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-lg font-semibold">{campaign.name}</h1>
            <CampaignStatus {...campaign} />
          </div>
          <p className="mt-1 text-sm text-muted">
            @{campaign.socialAccount.username}
          </p>
        </div>

        <Summary title={t("When someone comments on")}>
          <div className="flex items-center gap-3">
            {thumb && postVideo ? (
              <button
                type="button"
                onClick={() => {
                  videoDialog.current?.showModal();
                  // Rejects when the reel is closed before it has loaded.
                  videoDialog.current
                    ?.querySelector("video")
                    ?.play()
                    .catch(() => {});
                }}
                aria-label={t("Play reel preview")}
                className="relative shrink-0 rounded"
              >
                {thumb}
                <span
                  aria-hidden="true"
                  className="absolute inset-0 grid place-items-center rounded bg-black/30 text-white"
                >
                  <svg viewBox="0 0 24 24" className="h-5 w-5 fill-current">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                </span>
              </button>
            ) : thumb ? (
              thumb
            ) : (
              <div className="grid h-14 w-14 place-items-center rounded bg-surface-hover text-[10px] text-muted">
                {campaign.matchAnyPost || campaign.pendingNextReel ? "Any" : t("Post")}
              </div>
            )}
            <div className="min-w-0 text-sm">
              <p className="text-foreground">{trigger}</p>
              {postUrl && (
                <a
                  href={postUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-accent hover:underline"
                >
                  {t("View post")}
                </a>
              )}
            </div>
          </div>
        </Summary>

        <Summary title={t("And this comment has")}>
          <FieldBox>{matchText}</FieldBox>
          {campaign.dmTriggerEnabled && (
            <p className="text-xs text-muted">
              {t("Also replies when someone DMs")}{" "}
              {campaign.matchAnyWord ? t("anything") : t("these words")}.
            </p>
          )}
          {publicReplies.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs text-muted">{t("Public reply under the post")}</p>
              {publicReplies.map((m, i) => (
                <FieldBox key={i}>{m}</FieldBox>
              ))}
            </div>
          )}
        </Summary>

        {campaign.openingDmEnabled && (
          <Summary title={t("They will get an opening DM")}>
            <FieldBox>{campaign.openingDmMessage || t("Opening message")}</FieldBox>
            <FieldBox>{campaign.openingDmButtonLabel || t("Button")}</FieldBox>
          </Summary>
        )}

        {campaign.requireFollow && (
          <Summary title={t("They must follow first")}>
            <FieldBox>
              {campaign.followPromptMessage ||
                "quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over"}
            </FieldBox>
            <FieldBox>
              {campaign.followPromptButtonLabel || "i'm following"}
            </FieldBox>
          </Summary>
        )}

        <Summary title={t("And then, they will get a DM")}>
          <FieldBox>{campaign.dmMessage}</FieldBox>
          {hasLink && (
            <FieldBox>{campaign.linkButtonLabel || "Open link"}</FieldBox>
          )}
          {hasSecondLink && (
            <FieldBox>
              {campaign.trackedLinks?.[1]?.label || "Open link"}
            </FieldBox>
          )}
        </Summary>

        {hasLink && (
          <Summary title={t("The exact link sent")}>
            {campaign.trackedLinks
              ?.filter((link) => link.destinationUrl)
              .map((link, i) => (
                <div key={i} className="space-y-1">
                  <div className="rounded border border-border bg-surface px-3 py-2">
                    <p className="select-all break-all font-mono text-xs text-foreground">
                      {link.trackedUrl ?? link.destinationUrl}
                    </p>
                  </div>
                  <p className="text-xs text-muted">
                    {link.label ? `${link.label} · ` : ""}{t("redirects to")}{" "}
                    <span className="break-all">
                      {link.resolvedDestinationUrl ?? link.destinationUrl}
                    </span>
                  </p>
                </div>
              ))}
          </Summary>
        )}

        {campaign.followUpEnabled && campaign.followUpMessage && (
          <Summary title={t("Then a follow-up message")}>
            <FieldBox>{campaign.followUpMessage}</FieldBox>
            <p className="text-xs text-muted">
              {campaign.followUpDelayMinutes && campaign.followUpDelayMinutes > 0
                ? t("Sent {minutes} min after the link.", { minutes: campaign.followUpDelayMinutes })
                : t("Sent right after the link.")}
            </p>
          </Summary>
        )}
      </div>

      {/* Right: top bar + tabs */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-3 border-b border-border pb-3">
          <div className="flex gap-4">
            <TabButton active={tab === "insights"} onClick={() => setTab("insights")}>
              {t("Insights")}
            </TabButton>
            <TabButton active={tab === "preview"} onClick={() => setTab("preview")}>
              {t("Preview")}
            </TabButton>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/campaigns/${campaign.id}/edit`}
              className="rounded border border-border px-3 py-1.5 text-sm text-muted hover:text-foreground"
            >
              {t("Edit")}
            </Link>
            <button
              type="button"
              onClick={() => void toggleActive(campaign)}
              disabled={busy}
              className={`rounded border px-3 py-1.5 text-sm disabled:opacity-50 ${
                campaign.isActive
                  ? "border-error/30 text-error hover:bg-error/10"
                  : "border-success/30 text-success hover:bg-success/10"
              }`}
            >
              {campaign.isActive ? t("Stop") : t("Resume")}
            </button>
            <ActionMenu
              subject={campaign.name}
              actions={[
                ...(postUrl
                  ? [
                      {
                        label: copied ? t("Copied!") : t("Copy URL"),
                        keepOpen: true,
                        onSelect: () => void copyPostUrl(postUrl),
                      },
                    ]
                  : []),
                { label: t("Duplicate"), onSelect: () => void duplicate() },
                { label: t("Delete"), danger: true, onSelect: remove },
              ]}
            />
          </div>
        </div>

        {actionFailed && (
          <p role="alert" className="text-sm text-error">
            {t("That did not work. Please try again.")}
          </p>
        )}

        {tab === "insights" && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
              <StatCard
                label={t("Sends")}
                value={analytics.sent.toLocaleString(locale)}
                note={t("{count} runs", { count: campaign._count.deliveryLogs.toLocaleString(locale) })}
              />
              <StatCard
                label={t("Failed")}
                value={analytics.failed.toLocaleString(locale)}
                note={t("{count} skipped", { count: analytics.skipped.toLocaleString(locale) })}
              />
              <StatCard
                label={t("Clicks")}
                value={analytics.clicks.toLocaleString(locale)}
              />
              <StatCard label={t("CTR")} value={`${analytics.ctr}%`} />
            </div>
            {analytics.topKeywords.length > 0 && (
              <div className="panel rounded p-4">
                <h2 className="mb-2 text-sm font-semibold text-foreground">
                  {t("Top Keywords")}
                </h2>
                <ul className="space-y-1.5 text-sm">
                  {analytics.topKeywords.map(({ keyword, count }) => (
                    <li key={keyword} className="flex justify-between gap-3">
                      <span className="truncate text-foreground">{keyword}</span>
                      <span className="tabular-nums text-muted">
                        {count.toLocaleString(locale)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {tab === "preview" && (
          <div className="flex justify-center sm:justify-start">
          <CampaignPreview
            tab={previewTab}
            onTabChange={setPreviewTab}
            username={campaign.socialAccount.username}
            avatarUrl={avatarUrl}
            postThumb={postThumb}
            caption=""
            sampleComment={campaign.matchAnyWord ? t("nice!") : campaign.keywords[0] ?? "LINK"}
            dmTriggerEnabled={campaign.dmTriggerEnabled}
            publicReplyEnabled={campaign.publicReplyEnabled}
            publicReplyMessage={publicReplies[0] ?? ""}
            openingDmEnabled={campaign.openingDmEnabled}
            openingDmMessage={campaign.openingDmMessage ?? ""}
            openingDmButtonLabel={campaign.openingDmButtonLabel ?? ""}
            revealMessage={campaign.dmMessage}
            hasLink={hasLink}
            linkButtonLabel={campaign.linkButtonLabel ?? "Open link"}
            linkUrl={
              campaign.trackedLinks?.[0]?.trackedUrl ??
              campaign.trackedLinks?.[0]?.destinationUrl
            }
            hasSecondLink={hasSecondLink}
            secondLinkButtonLabel={
              campaign.trackedLinks?.[1]?.label ?? "Open link"
            }
            requireFollow={campaign.requireFollow}
            followPromptMessage={campaign.followPromptMessage ?? ""}
            followPromptButtonLabel={
              campaign.followPromptButtonLabel ?? "i'm following"
            }
            followUpEnabled={campaign.followUpEnabled ?? false}
            followUpMessage={campaign.followUpMessage ?? ""}
            followUpDelayMinutes={campaign.followUpDelayMinutes ?? 0}
          />
          </div>
        )}
      </div>

      {postVideo && (
        <dialog
          ref={videoDialog}
          aria-label={t("Campaign reel")}
          // A click on the dialog itself is a click outside its content.
          onClick={(event) => {
            if (event.target === event.currentTarget) event.currentTarget.close();
          }}
          onClose={(event) => event.currentTarget.querySelector("video")?.pause()}
          className="m-auto max-w-[95vw] rounded bg-black p-0 text-white backdrop:bg-black/80"
        >
          <div className="flex justify-end p-2">
            <button
              type="button"
              onClick={() => videoDialog.current?.close()}
              className="rounded px-3 py-1.5 text-sm hover:bg-white/10"
            >
              {t("Close")}
            </button>
          </div>
          <video
            src={postVideo}
            controls
            loop
            playsInline
            preload="none"
            className="max-h-[80vh] max-w-full"
          />
        </dialog>
      )}
    </div>
  );
}

function Summary({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      {children}
    </div>
  );
}

function FieldBox({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded border border-border bg-surface px-3 py-2 text-sm text-foreground">
      {children}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`border-b-2 pb-2 text-sm font-medium ${
        active
          ? "border-accent text-foreground"
          : "border-transparent text-muted hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}
